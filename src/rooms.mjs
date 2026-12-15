// The lobby: players, rooms, and the race flow. Transport-free: a player's `conn` only needs
// sendJson(obj) and close(code, reason), so tests drive it with plain objects and a fake clock.
//
// The server is a relay, not a referee: each game simulates its own ship and sends snapshots;
// the server keeps rooms, starts races on a shared clock, forwards snapshots and effects,
// and settles the results.
import { PROTOCOL_VERSION, TRACKS, RACERS, LIMITS, CODE_ALPHABET, cleanName, cleanCode, num } from './protocol.mjs';

const FX_KINDS = new Set(['emp', 'ram']);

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
      id: 'p' + (this.nextId++).toString(36), conn, name: 'Waster', racer: 'vex', hello: false,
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
    if (m.v !== PROTOCOL_VERSION) {
      this.error(p, 'version', 'This game and the server are different versions. Reload the page to update.');
      return p.conn.close(1008, 'protocol version');
    }
    p.hello = true;
    p.name = cleanName(m.name);
    if (RACERS.includes(m.racer)) p.racer = m.racer;
    this.send(p, { t: 'welcome', id: p.id, name: p.name, v: PROTOCOL_VERSION, s: this.now(), tracks: TRACKS, racers: RACERS, roomSize: this.limits.roomSize });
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
      players: new Map(), startAt: 0, firstFinishAt: 0, race: 0, created: this.now(),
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
    if (room.players.size >= this.limits.roomSize) return this.error(p, 'roomfull', `Room ${code} is full.`);
    if (room.phase !== 'lobby') return this.error(p, 'racing', `Room ${code} is racing. Join when the race ends.`);
    this.leaveRoom(p);
    this.enter(p, room);
  }

  enter(p, room) {
    const used = new Set([...room.players.values()].map(o => o.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    Object.assign(p, { room, slot, ready: false, state: null, stateFresh: false, finished: false, finishTime: null, progress: 0 });
    room.players.set(p.id, p);
    if (!room.players.has(room.host)) room.host = p.id;
    this.sendRoom(room);
  }

  leaveRoom(p) {
    const room = p.room;
    if (!room) return;
    room.players.delete(p.id);
    p.room = null; p.ready = false; p.state = null;
    if (room.players.size === 0) { this.rooms.delete(room.code); return; }
    if (room.host === p.id) room.host = [...room.players.values()].sort((a, b) => a.slot - b.slot)[0].id;
    for (const o of room.players.values()) this.send(o, { t: 'left', id: p.id });
    if (room.phase === 'racing' || room.phase === 'countdown') this.checkRaceEnd(room);
    if (room.phase === 'lobby') this.maybeAutoStart(room);
    this.sendRoom(room);
  }

  roomView(room) {
    return {
      code: room.code, public: room.public, host: room.host, phase: room.phase, track: room.track, race: room.race,
      players: [...room.players.values()].sort((a, b) => a.slot - b.slot)
        .map(o => ({ id: o.id, name: o.name, racer: o.racer, slot: o.slot, ready: o.ready })),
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

  config(p, m) {
    const room = p.room;
    if (!room) return this.error(p, 'noroom', 'You are not in a room.');
    if (room.host !== p.id) return this.error(p, 'host', 'Only the host picks the track.');
    if (room.phase !== 'lobby') return this.error(p, 'racing', 'Wait for the race to end.');
    if (!TRACKS.includes(m.track)) return this.error(p, 'bad', 'Unknown track.');
    room.track = m.track;
    this.sendRoom(room);
  }

  // ---- the race ------------------------------------------------------------------------------

  /** everyone but the host has said ready (the host says so by pressing Start) */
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

  /** a public room starts by itself once two or more players are all ready */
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
    // the grid: a fresh shuffle each race, so nobody always starts on the back row
    const grid = [...room.players.keys()];
    for (let i = grid.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [grid[i], grid[j]] = [grid[j], grid[i]];
    }
    for (const o of room.players.values()) Object.assign(o, { state: null, stateFresh: false, finished: false, finishTime: null, progress: 0 });
    const msg = { t: 'start', race: room.race, track: room.track, startAt: room.startAt, s: t, grid, room: this.roomView(room) };
    for (const o of room.players.values()) this.send(o, msg);
  }

  state(p, m) {
    const room = p.room;
    if (!room || (room.phase !== 'racing' && room.phase !== 'countdown') || m.race !== room.race) return;
    const d = m.d;
    if (!d || typeof d !== 'object') return;
    // only known fields, only numbers: this is copied to every other player in the room
    p.state = {
      id: p.id, k: num(m.k), p: num(d.p), x: num(d.x), y: num(d.y), yw: num(d.yw), pt: num(d.pt),
      v: num(d.v), l: num(d.l), h: num(d.h, 1), f: num(d.f) | 0,
    };
    p.progress = p.state.p;
    p.stateFresh = true;
  }

  fx(p, m) {
    const room = p.room;
    if (!room || room.phase !== 'racing' || !FX_KINDS.has(m.kind) || !Array.isArray(m.to)) return;
    const msg = { t: 'fx', kind: m.kind, from: p.id, a: num(m.a), b: num(m.b) };
    for (const id of m.to.slice(0, this.limits.roomSize)) {
      const o = room.players.get(id);
      if (o && o !== p) this.send(o, msg);
    }
  }

  finish(p, m) {
    const room = p.room;
    if (!room || room.phase !== 'racing' || p.finished || m.race !== room.race) return;
    const t = this.now(), elapsed = (t - room.startAt) / 1000;
    // trust the game's own clock, within reason: it can't claim to have finished before it could have
    const time = Math.min(Math.max(num(m.time, elapsed), elapsed - 2), elapsed + 1);
    p.finished = true;
    p.finishTime = Math.max(0, time);
    if (!room.firstFinishAt) room.firstFinishAt = t;
    const place = [...room.players.values()].filter(o => o.finished).length;
    const msg = { t: 'finished', id: p.id, time: p.finishTime, place };
    for (const o of room.players.values()) this.send(o, msg);
    this.checkRaceEnd(room);
  }

  checkRaceEnd(room) {
    if (room.phase !== 'racing' && room.phase !== 'countdown') return;
    const t = this.now(), list = [...room.players.values()];
    const done = list.length === 0
      || (room.phase === 'racing' && list.every(o => o.finished))
      || (room.firstFinishAt && t - room.firstFinishAt >= this.limits.finishWindowMs)
      || t - room.startAt >= this.limits.raceMaxMs;
    if (done) this.endRace(room);
  }

  endRace(room) {
    const list = [...room.players.values()];
    const finished = list.filter(o => o.finished).sort((a, b) => a.finishTime - b.finishTime);
    const rest = list.filter(o => !o.finished).sort((a, b) => b.progress - a.progress);
    const results = [...finished, ...rest].map((o, i) => ({
      id: o.id, name: o.name, racer: o.racer, place: i + 1, time: o.finished ? o.finishTime : null,
    }));
    room.phase = 'lobby';
    for (const o of list) Object.assign(o, { ready: false, state: null, stateFresh: false });
    const msg = { t: 'results', race: room.race, track: room.track, results };
    for (const o of list) this.send(o, msg);
    this.sendRoom(room);
  }

  /** called tickHz times a second: phase changes on the clock, then each room's ship states */
  tick() {
    const t = this.now();
    for (const room of this.rooms.values()) {
      if (room.phase === 'countdown' && t >= room.startAt) room.phase = 'racing';
      if (room.phase === 'racing') this.checkRaceEnd(room);
      if (room.phase !== 'racing' && room.phase !== 'countdown') continue;
      const p = [];
      for (const o of room.players.values()) if (o.stateFresh && o.state) { p.push(o.state); o.stateFresh = false; }
      if (!p.length) continue;
      const msg = { t: 'states', s: t, race: room.race, p };
      for (const o of room.players.values()) this.send(o, msg);
    }
  }

  stats() {
    return { rooms: this.rooms.size, players: this.players.size, racing: [...this.rooms.values()].filter(r => r.phase !== 'lobby').length };
  }
}
