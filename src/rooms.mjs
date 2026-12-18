// The lobby: players, rooms, and the race flow. Transport-free: a player's `conn` only needs
// sendJson(obj) and close(code, reason), so tests drive it with plain objects and a fake clock.
//
// The server is a relay, not a referee: each game simulates its own ship and sends snapshots;
// the server keeps rooms, starts races on a shared clock, forwards snapshots and effects,
// and settles the results.
//
// Bots: the host asks for some (`config`), and they fill the room's empty seats, giving a seat up
// whenever a player joins. The host's game flies them and reports them with its own ship; the
// server lists them, relays them like players, and ranks them in the results. If the host leaves
// mid-race the next host's game takes them over.
import {
  PROTOCOL_VERSION, MIN_PROTOCOL_VERSION, TRACKS, RACERS, BOT_LEVELS, BOT_ROSTER, LIMITS, CODE_ALPHABET,
  cleanName, cleanCode, num,
} from './protocol.mjs';

const FX_KINDS = new Set(['emp', 'ram']);
/** a game that can fly bots for its room */
const canHostBots = p => !!p && p.v >= 2;

export class Lobby {
  constructor({ now = Date.now, limits = {}, random = Math.random } = {}) {
    this.now = now;
    this.random = random;
    this.limits = { ...LIMITS, ...limits };
    /** @type {Map<string, any>} id → player */
    this.players = new Map();
    /** @type {Map<string, any>} code → room */
    this.rooms = new Map();
    this.nextId = 1;
    this.nextBot = 1;
    this.started = now();
  }

  // ---- connections ---------------------------------------------------------------------------

  /** a new connection; returns its player record (not yet introduced: it must say hello first) */
  connect(conn) {
    if (this.players.size >= this.limits.connections) {
      conn.sendJson({ t: 'error', code: 'full', msg: 'The server is full. Try again in a minute.' });
      conn.close(1013, 'server full');
      return null;
    }
    const p = {
      id: 'p' + (this.nextId++).toString(36), conn, name: 'Waster', racer: 'vex', hello: false, v: 0,
      room: null, slot: 0, ready: false,
      state: null, stateFresh: false, finished: false, finishTime: null, progress: 0,
      rate: { windowStart: this.now(), count: 0, strikes: 0 },
    };
    this.players.set(p.id, p);
    return p;
  }

  disconnect(p) {
    if (!p || !this.players.has(p.id)) return;
    this.leaveRoom(p);
    this.players.delete(p.id);
  }

  send(p, obj) {
    try { p.conn.sendJson(obj); } catch { /* the socket is going away; its close handler cleans up */ }
  }

  error(p, code, msg) { this.send(p, { t: 'error', code, msg }); }

  /** one text message from a player's connection */
  receive(p, text) {
    if (!this.allow(p)) return;
    let m;
    try { m = JSON.parse(text); } catch { return this.error(p, 'bad', 'Messages must be JSON.'); }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return this.error(p, 'bad', 'Messages need a "t" type.');
    this.handle(p, m);
  }

  /** the per-connection message budget; a client that keeps blowing it is disconnected */
  allow(p) {
    const r = p.rate, t = this.now();
    if (t - r.windowStart >= 1000) {
      if (r.count <= this.limits.messagesPerSecond) r.strikes = Math.max(0, r.strikes - 1);
      r.windowStart = t; r.count = 0;
    }
    r.count++;
    if (r.count <= this.limits.messagesPerSecond) return true;
    if (r.count === this.limits.messagesPerSecond + 1) {
      r.strikes++;
      this.error(p, 'rate', 'Too many messages.');
      if (r.strikes >= 5) p.conn.close(1008, 'too many messages');
    }
    return false;
  }

  // ---- messages ------------------------------------------------------------------------------

  handle(p, m) {
    if (m.t === 'ping') return this.send(p, { t: 'pong', c: num(m.c), s: this.now() });
    if (m.t === 'hello') return this.hello(p, m);
    if (!p.hello) return this.error(p, 'hello', 'Say hello first.');
    switch (m.t) {
      case 'quick': return this.quick(p);
      case 'create': return this.create(p, m);
      case 'join': return this.join(p, m);
      case 'leave': this.leaveRoom(p); return this.send(p, { t: 'room', room: null });
      case 'set': return this.set(p, m);
      case 'config': return this.config(p, m);
      case 'start': return this.startRequest(p);
      case 'state': return this.state(p, m);
      case 'fx': return this.fx(p, m);
      case 'finish': return this.finish(p, m);
      default: return this.error(p, 'bad', `Unknown message "${String(m.t).slice(0, 20)}".`);
    }
  }

  hello(p, m) {
    if (!Number.isInteger(m.v) || m.v < MIN_PROTOCOL_VERSION || m.v > PROTOCOL_VERSION) {
      this.error(p, 'version', 'This game and the server are different versions. Reload the page to update.');
      return p.conn.close(1008, 'protocol version');
    }
    p.hello = true;
    p.v = m.v;
    p.name = cleanName(m.name);
    if (RACERS.includes(m.racer)) p.racer = m.racer;
    this.send(p, { t: 'welcome', id: p.id, name: p.name, v: p.v, s: this.now(), tracks: TRACKS, racers: RACERS, roomSize: this.limits.roomSize });
  }

  // ---- rooms ---------------------------------------------------------------------------------

  newCode() {
    for (let i = 0; i < 200; i++) {
      let c = '';
      for (let k = 0; k < 4; k++) c += CODE_ALPHABET[Math.floor(this.random() * CODE_ALPHABET.length)];
      if (!this.rooms.has(c)) return c;
    }
    return null;
  }

  newRoom(host, isPublic) {
    if (this.rooms.size >= this.limits.rooms) { this.error(host, 'busy', 'No free rooms right now. Try again soon.'); return null; }
    const code = this.newCode();
    if (!code) { this.error(host, 'busy', 'No free rooms right now. Try again soon.'); return null; }
    const room = {
      code, public: isPublic, host: host.id, phase: 'lobby', track: TRACKS[0],
      players: new Map(), startAt: 0, firstFinishAt: 0, playersDoneAt: 0, race: 0, created: this.now(),
      /** bots: the number the host asked for, their skill, and the ones in the room now (id → bot) */
      botWant: 0, botLevel: 'normal', bots: new Map(),
    };
    this.rooms.set(code, room);
    return room;
  }

  quick(p) {
    let best = null;
    for (const r of this.rooms.values()) {
      if (!r.public || r.phase !== 'lobby' || r.players.size >= this.limits.roomSize || r === p.room) continue;
      if (!best || r.players.size > best.players.size) best = r;
    }
    this.leaveRoom(p);
    const room = best || this.newRoom(p, true);
    if (room) this.enter(p, room);
  }

  create(p, m) {
    this.leaveRoom(p);
    const room = this.newRoom(p, m.public === true);
    if (room) this.enter(p, room);
  }

  join(p, m) {
    const code = cleanCode(m.code), room = this.rooms.get(code);
    if (!room) return this.error(p, 'noroom', `No room with the code ${code || '(blank)'}.`);
    if (room === p.room) return this.sendRoom(room);
    // bots don't fill a room: a player always gets a bot's seat
    if (room.players.size >= this.limits.roomSize) return this.error(p, 'roomfull', `Room ${code} is full.`);
    if (room.phase !== 'lobby') return this.error(p, 'racing', `Room ${code} is racing. Join when the race ends.`);
    this.leaveRoom(p);
    this.enter(p, room);
  }

  /** every racer in the room: players, then bots */
  racers(room) { return [...room.players.values(), ...room.bots.values()]; }

  freeSlot(room) {
    const used = new Set(this.racers(room).map(o => o.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    return slot;
  }

  enter(p, room) {
    // every seat taken with bots in some of them: the newest bot gives its seat up
    if (this.racers(room).length >= this.limits.roomSize && room.bots.size) room.bots.delete([...room.bots.keys()].at(-1));
    const slot = this.freeSlot(room);
    Object.assign(p, { room, slot, ready: false, state: null, stateFresh: false, finished: false, finishTime: null, progress: 0 });
    room.players.set(p.id, p);
    if (!room.players.has(room.host)) room.host = p.id;
    this.fillBots(room);
    this.sendRoom(room);
  }

  /** the next host when the host goes: a game that can fly bots if there is one, then the lowest slot */
  pickHost(room) {
    return [...room.players.values()].sort((a, b) => Number(canHostBots(b)) - Number(canHostBots(a)) || a.slot - b.slot)[0].id;
  }

  leaveRoom(p) {
    const room = p.room;
    if (!room) return;
    room.players.delete(p.id);
    p.room = null; p.ready = false; p.state = null;
    if (room.players.size === 0) { this.rooms.delete(room.code); return; }
    if (room.host === p.id) room.host = this.pickHost(room);
    for (const o of room.players.values()) this.send(o, { t: 'left', id: p.id });
    if (room.phase === 'racing' || room.phase === 'countdown') {
      // the bots go on with the new host's game flying them; a game that can't fly them retires them
      if (room.bots.size && !canHostBots(room.players.get(room.host))) {
        for (const id of room.bots.keys()) for (const o of room.players.values()) this.send(o, { t: 'left', id });
        room.bots.clear();
      }
      this.checkRaceEnd(room);
    }
    if (room.phase === 'lobby') { this.fillBots(room); this.maybeAutoStart(room); }
    this.sendRoom(room);
  }

  /**
   * Bots to match what the host asked for, in the seats players leave free (lobby only). None when the
   * host's game can't fly them.
   */
  fillBots(room) {
    if (room.phase !== 'lobby') return;
    const want = canHostBots(room.players.get(room.host)) ? Math.max(0, Math.min(room.botWant, this.limits.roomSize - room.players.size)) : 0;
    while (room.bots.size > want) room.bots.delete([...room.bots.keys()].at(-1));
    while (room.bots.size < want) {
      const pick = this.botPick(room);
      const id = 'b' + (this.nextBot++).toString(36);
      room.bots.set(id, {
        id, bot: true, name: pick.name, racer: pick.racer, slot: this.freeSlot(room),
        state: null, stateFresh: false, finished: false, finishTime: null, progress: 0,
      });
    }
  }

  /** a bot from the roster not already in the room, in whichever ship the room has fewest of */
  botPick(room) {
    const names = new Set([...room.bots.values()].map(b => b.name));
    const count = r => this.racers(room).filter(o => o.racer === r).length;
    const left = BOT_ROSTER.filter(b => !names.has(b.name));
    const fewest = Math.min(...left.map(b => count(b.racer)));
    const pool = left.filter(b => count(b.racer) === fewest);
    return pool[Math.floor(this.random() * pool.length)];
  }

  roomView(room) {
    return {
      code: room.code, public: room.public, host: room.host, phase: room.phase, track: room.track, race: room.race,
      bots: room.botWant, botLevel: room.botLevel,
      players: this.racers(room).sort((a, b) => a.slot - b.slot)
        .map(o => (o.bot
          ? { id: o.id, name: o.name, racer: o.racer, slot: o.slot, ready: true, bot: true }
          : { id: o.id, name: o.name, racer: o.racer, slot: o.slot, ready: o.ready })),
    };
  }

  sendRoom(room) {
    const msg = { t: 'room', room: this.roomView(room) };
    for (const o of room.players.values()) this.send(o, msg);
  }

  set(p, m) {
    let changed = false;
    if (typeof m.name === 'string') { p.name = cleanName(m.name); changed = true; }
    const room = p.room;
    if (room && room.phase !== 'lobby' && (m.racer !== undefined || m.ready !== undefined)) {
      return this.error(p, 'racing', 'Wait for the race to end.');
    }
    if (RACERS.includes(m.racer) && m.racer !== p.racer) { p.racer = m.racer; changed = true; }
    if (typeof m.ready === 'boolean' && room) { p.ready = m.ready; changed = true; }
    if (room && changed) { this.sendRoom(room); this.maybeAutoStart(room); }
  }

  /** host only, in the lobby: the track, how many bots, and how well they fly */
  config(p, m) {
    const room = p.room;
    if (!room) return this.error(p, 'noroom', 'You are not in a room.');
    if (room.host !== p.id) return this.error(p, 'host', 'Only the host sets up the race.');
    if (room.phase !== 'lobby') return this.error(p, 'racing', 'Wait for the race to end.');
    if (m.track !== undefined && !TRACKS.includes(m.track)) return this.error(p, 'bad', 'Unknown track.');
    const bots = m.bots === undefined ? undefined : num(m.bots, -1);
    if (bots !== undefined && !(Number.isInteger(bots) && bots >= 0 && bots < this.limits.roomSize)) {
      return this.error(p, 'bad', `Bots: 0 to ${this.limits.roomSize - 1}.`);
    }
    if (m.botLevel !== undefined && !BOT_LEVELS.includes(m.botLevel)) return this.error(p, 'bad', 'Bot skill: easy, normal or hard.');
    if (m.track === undefined && bots === undefined && m.botLevel === undefined) return this.error(p, 'bad', 'Nothing to change.');
    if (m.track !== undefined) room.track = m.track;
    if (bots !== undefined) room.botWant = bots;
    if (m.botLevel !== undefined) room.botLevel = m.botLevel;
    this.fillBots(room);
    this.sendRoom(room);
  }

  // ---- the race ------------------------------------------------------------------------------

  /** everyone but the host has said ready (the host says so by pressing Start; bots are always ready) */
  othersReady(room) {
    return [...room.players.values()].every(o => o.ready || o.id === room.host);
  }

  startRequest(p) {
    const room = p.room;
    if (!room) return this.error(p, 'noroom', 'You are not in a room.');
    if (room.host !== p.id) return this.error(p, 'host', 'Only the host starts the race.');
    if (room.phase !== 'lobby') return this.error(p, 'racing', 'The race has already started.');
    if (!this.othersReady(room)) return this.error(p, 'notready', 'Everyone has to be ready first.');
    this.startRace(room);
  }

  /** a public room starts by itself once two or more players (bots don't count) are all ready */
  maybeAutoStart(room) {
    if (!room.public || room.phase !== 'lobby' || room.players.size < 2) return;
    if ([...room.players.values()].every(o => o.ready)) this.startRace(room);
  }

  startRace(room) {
    const t = this.now();
    room.phase = 'countdown';
    room.race++;
    room.startAt = t + this.limits.countdownMs;
    room.firstFinishAt = 0;
    room.playersDoneAt = 0;
    // the grid: a fresh shuffle each race, so nobody always starts on the back row
    const grid = this.racers(room).map(o => o.id);
    for (let i = grid.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [grid[i], grid[j]] = [grid[j], grid[i]];
    }
    for (const o of this.racers(room)) Object.assign(o, { state: null, stateFresh: false, finished: false, finishTime: null, progress: 0 });
    const msg = { t: 'start', race: room.race, track: room.track, startAt: room.startAt, s: t, grid, room: this.roomView(room) };
    for (const o of room.players.values()) this.send(o, msg);
  }

  /** a ship state as relayed: only known fields, only numbers (it is copied to every other player in the room) */
  cleanState(id, k, d) {
    return {
      id, k: num(k), p: num(d.p), x: num(d.x), y: num(d.y), yw: num(d.yw), pt: num(d.pt),
      v: num(d.v), l: num(d.l), h: num(d.h, 1), f: num(d.f) | 0,
    };
  }

  state(p, m) {
    const room = p.room;
    if (!room || (room.phase !== 'racing' && room.phase !== 'countdown') || m.race !== room.race) return;
    // the host's game reports the bots it flies alongside its own ship
    if (Array.isArray(m.bots) && room.host === p.id) {
      for (const e of m.bots.slice(0, this.limits.roomSize)) {
        const b = e && typeof e === 'object' ? room.bots.get(e.id) : null;
        if (!b || !e.d || typeof e.d !== 'object') continue;
        b.state = this.cleanState(b.id, m.k, e.d);
        b.progress = b.state.p;
        b.stateFresh = true;
      }
    }
    const d = m.d;
    if (!d || typeof d !== 'object') return;
    p.state = this.cleanState(p.id, m.k, d);
    p.progress = p.state.p;
    p.stateFresh = true;
  }

  fx(p, m) {
    const room = p.room;
    if (!room || room.phase !== 'racing' || !FX_KINDS.has(m.kind) || !Array.isArray(m.to)) return;
    // `as`: the host sends for one of its bots
    let from = p.id;
    if (m.as !== undefined) {
      if (room.host !== p.id || !room.bots.has(m.as)) return;
      from = m.as;
    }
    const msg = { t: 'fx', kind: m.kind, from, a: num(m.a), b: num(m.b) };
    const host = room.players.get(room.host);
    for (const id of m.to.slice(0, this.limits.roomSize)) {
      const o = room.players.get(id);
      if (o) { if (o !== p) this.send(o, msg); continue; }
      // a bot was hit: its host's game applies it (`to` says which bot)
      if (room.bots.has(id) && id !== from && host && host !== p) this.send(host, { ...msg, to: id });
    }
  }

  finish(p, m) {
    const room = p.room;
    if (!room || room.phase !== 'racing' || m.race !== room.race) return;
    let who = p;
    if (m.as !== undefined) {
      if (room.host !== p.id) return;
      who = room.bots.get(m.as);
      if (!who) return;
    }
    if (who.finished) return;
    const t = this.now(), elapsed = (t - room.startAt) / 1000;
    // trust the game's own clock, within reason: it can't claim to have finished before it could have
    const time = Math.min(Math.max(num(m.time, elapsed), elapsed - 2), elapsed + 1);
    who.finished = true;
    who.finishTime = Math.max(0, time);
    // the clock on the stragglers starts with the first player home, not the first bot
    if (!who.bot && !room.firstFinishAt) room.firstFinishAt = t;
    const place = this.racers(room).filter(o => o.finished).length;
    const msg = { t: 'finished', id: who.id, time: who.finishTime, place };
    for (const o of room.players.values()) this.send(o, msg);
    this.checkRaceEnd(room);
  }

  checkRaceEnd(room) {
    if (room.phase !== 'racing' && room.phase !== 'countdown') return;
    const t = this.now(), list = [...room.players.values()];
    let done = list.length === 0
      || (room.firstFinishAt && t - room.firstFinishAt >= this.limits.finishWindowMs)
      || t - room.startAt >= this.limits.raceMaxMs;
    // every player home: the bots still flying get a short while to cross the line
    if (!done && room.phase === 'racing' && list.every(o => o.finished)) {
      if ([...room.bots.values()].every(b => b.finished)) done = true;
      else {
        if (!room.playersDoneAt) room.playersDoneAt = t;
        done = t - room.playersDoneAt >= this.limits.botGraceMs;
      }
    }
    if (done) this.endRace(room);
  }

  endRace(room) {
    const list = this.racers(room);
    const finished = list.filter(o => o.finished).sort((a, b) => a.finishTime - b.finishTime);
    const rest = list.filter(o => !o.finished).sort((a, b) => b.progress - a.progress);
    const results = [...finished, ...rest].map((o, i) => ({
      id: o.id, name: o.name, racer: o.racer, place: i + 1, time: o.finished ? o.finishTime : null, ...(o.bot ? { bot: true } : {}),
    }));
    room.phase = 'lobby';
    for (const o of list) Object.assign(o, { state: null, stateFresh: false });
    for (const o of room.players.values()) o.ready = false;
    const msg = { t: 'results', race: room.race, track: room.track, results };
    for (const o of room.players.values()) this.send(o, msg);
    // seats may have changed hands during the race (a player left): bots back to what the host asked for
    this.fillBots(room);
    this.sendRoom(room);
  }

  /** called tickHz times a second: phase changes on the clock, then each room's ship states */
  tick() {
    const t = this.now();
    for (const room of this.rooms.values()) {
      if (room.phase === 'countdown' && t >= room.startAt) room.phase = 'racing';
      if (room.phase === 'racing') this.checkRaceEnd(room);
      if (room.phase !== 'racing' && room.phase !== 'countdown') continue;
      const p = [], bots = [];
      for (const o of room.players.values()) if (o.stateFresh && o.state) { p.push(o.state); o.stateFresh = false; }
      for (const b of room.bots.values()) if (b.stateFresh && b.state) { bots.push(b.state); b.stateFresh = false; }
      if (!p.length && !bots.length) continue;
      const msg = { t: 'states', s: t, race: room.race, p: [...p, ...bots] };
      // the host flies the bots: it doesn't need them back
      const forHost = bots.length ? (p.length ? { t: 'states', s: t, race: room.race, p } : null) : msg;
      for (const o of room.players.values()) {
        const m = o.id === room.host ? forHost : msg;
        if (m) this.send(o, m);
      }
    }
  }

  stats() {
    const rooms = [...this.rooms.values()];
    return {
      rooms: this.rooms.size, players: this.players.size, racing: rooms.filter(r => r.phase !== 'lobby').length,
      bots: rooms.reduce((n, r) => n + r.bots.size, 0),
    };
  }
}
