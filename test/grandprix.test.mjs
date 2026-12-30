import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../src/rooms.mjs';
import { GP, GP_RULES, PARTS, PART_MARKS, PRICES, Series, addMove, flashOf, noMoves, pickTracks } from '../src/grandprix.mjs';
import { BOT_ROSTER, LIMITS, NEW_RACERS, PROTOCOL_VERSION, RACERS, TRACKS } from '../src/protocol.mjs';

/** a lobby on a hand-wound clock; `join` connects a game that knows Grands Prix unless told otherwise */
function setup(limits = {}) {
  let t = 1_000_000;
  const clock = { get: () => t, add: ms => { t += ms; } };
  let seed = 23;
  const lobby = new Lobby({ now: clock.get, limits: { countdownMs: 3000, ...limits }, random: () => ((seed = (seed * 16807) % 2147483647) / 2147483647) });
  const join = (name = 'Pilot', hello = {}) => {
    const conn = { out: [], closed: null, sendJson(o) { this.out.push(JSON.parse(JSON.stringify(o))); }, close(code, reason) { this.closed = { code, reason }; } };
    const p = lobby.connect(conn);
    const say = m => lobby.receive(p, JSON.stringify(m));
    const last = type => [...conn.out].reverse().find(m => m.t === type);
    const all = type => conn.out.filter(m => m.t === type);
    say({ t: 'hello', v: PROTOCOL_VERSION, name, gp: true, ...hello });
    return { p, id: p.id, conn, say, last, all, room: () => last('room').room };
  };
  return { lobby, clock, join };
}
const OLD = { gp: undefined };

/** a room set to a Grand Prix, `names` in it, everyone ready but the host */
function gpRoom(names, { bots = 0, limits } = {}) {
  const env = setup(limits);
  const all = names.map(n => env.join(n));
  all[0].say({ t: 'create' });
  for (const o of all.slice(1)) { o.say({ t: 'join', code: all[0].p.room.code }); }
  all[0].say({ t: 'config', format: 'gp', bots });
  for (const o of all.slice(1)) o.say({ t: 'set', ready: true });
  /** fly the race that has started: `order` cross the line a second apart, everyone else is left out there with `rest` of the way flown; `flash`: id → [move, how many times] */
  const fly = (order, rest = {}, flash = {}) => {
    env.clock.add(3000); env.lobby.tick();
    const race = Math.max(...all.map(o => o.last('start').race)), host = all.find(o => o.p.room?.host === o.id);
    const send = (id, m, d) => { const o = all.find(x => x.id === id); if (o) o.say(m); else host.say({ ...m, as: id, d: undefined, ...(d ? { bots: [{ id, d }] } : {}) }); };
    for (const [id, p] of Object.entries(rest)) send(id, { t: 'state', race, d: { p } }, { p });
    env.clock.add(60_000);
    for (const [id, [k, n]] of Object.entries(flash)) for (let i = 0; i < n; i++) { env.clock.add(100); send(id, { t: 'flash', race, k }); }
    order.forEach((id, i) => {
      const d = { p: 9000 };
      send(id, { t: 'state', race, d }, d);
      env.clock.add(1000);
      send(id, { t: 'finish', race, time: 60 + i + 1 });
    });
    if (Object.keys(rest).length) { env.clock.add(LIMITS.finishWindowMs); env.lobby.tick(); }
  };
  const ready = (...who) => { for (const o of who.length ? who : all) o.say({ t: 'set', ready: true }); };
  return { ...env, all, fly, ready, a: all[0], b: all[1], c: all[2] };
}
const row = (gp, id) => gp.table.find(r => r.id === id);

test('the new racers fly online, for players and as bots of a game that knows them', () => {
  assert.deepEqual(RACERS, ['vex', 'nyla', 'grokk', 'k7', 'bomber', 'junky']);
  const { join } = setup();
  const a = join('Ana', { racer: 'bomber' });
  assert.deepEqual(a.last('welcome').racers, RACERS);
  a.say({ t: 'create' });
  assert.equal(a.room().players[0].racer, 'bomber');
  a.say({ t: 'set', racer: 'junky' });
  assert.equal(a.room().players[0].racer, 'junky');
  // six racers, one of each: the room gets the ships it is short of first
  a.say({ t: 'config', bots: 5 });
  assert.deepEqual(a.room().players.filter(o => o.bot).map(o => o.racer).sort(), ['bomber', 'grokk', 'k7', 'nyla', 'vex']);
  // an older game hosting: only ships it can fly
  const o = join('Old', OLD);
  o.say({ t: 'create' }); o.say({ t: 'config', bots: 7 });
  assert.equal(o.room().players.length, 8);
  assert.ok(o.room().players.every(x => !NEW_RACERS.includes(x.racer)));
  assert.equal(new Set(BOT_ROSTER.map(b => b.name)).size, BOT_ROSTER.length);
  assert.ok(BOT_ROSTER.every(b => RACERS.includes(b.racer) && b.name.length <= LIMITS.nameLength));
});

test('bombs are relayed with where they were dropped, and so is word that one hit', () => {
  const { join } = setup();
  const a = join('Ana', { racer: 'bomber' }), b = join('Bo');
  a.say({ t: 'create' }); b.say({ t: 'join', code: a.p.room.code }); b.say({ t: 'set', ready: true });
  a.say({ t: 'start' }); a.p.room.phase = 'racing';
  a.say({ t: 'fx', kind: 'bomb', to: [b.id], a: 1234.5, b: -6, c: 7 });
  assert.deepEqual(b.last('fx'), { t: 'fx', kind: 'bomb', from: a.id, a: 1234.5, b: -6, c: 7 });
  b.say({ t: 'fx', kind: 'bombhit', to: [a.id] });
  assert.deepEqual(a.last('fx'), { t: 'fx', kind: 'bombhit', from: b.id, a: 0, b: 0 });
});

test('the rules: F1 points, money mostly for flash with some for the podium and the last in the standings, and the prices of the game\'s Garage', () => {
  assert.deepEqual(GP.points, [25, 18, 15, 12, 10, 8, 6, 4, 2, 1]);
  assert.equal(GP.races, 5);
  assert.deepEqual(GP.prizes, [1500, 1000, 500]);
  assert.deepEqual(GP.flash, { near: 100, chain: 200, trick: 50, pass: 200, blown: 500, wreck: 1000 });
  assert.deepEqual([GP.stars, GP.lapPoints, GP.underdog], [[3500, 1500, 500], 3, 1000]);
  assert.ok(GP.stars[0] > GP.prizes[0]); // the flashiest driver earns more than the winner
  assert.equal(GP_RULES.flashiest, 3500); // (what games from before 1.44.0 read)
  assert.deepEqual(PARTS, ['engine', 'thrusters', 'armor', 'boost', 'nanites']);
  assert.ok(PARTS.every(c => PRICES[c].length === PART_MARKS));
  // SpaceWastelandRacer src/data/parts.ts: Mk I, II and X
  assert.deepEqual(PARTS.map(c => [PRICES[c][0], PRICES[c][1], PRICES[c][9]]), [[1400, 2400, 26900], [1200, 2100, 22900], [1100, 1800, 20200], [1300, 2200, 24200], [1700, 2900, 32300]]);
  const { join } = setup();
  assert.deepEqual(join().last('welcome').gp, GP_RULES);
});

test('five different tracks are picked for a new room; the host can change them', () => {
  const picked = pickTracks(TRACKS, 5);
  assert.equal(new Set(picked).size, 5);
  const { a, b } = gpRoom(['Ana', 'Bo']);
  const gp = b.room().gp;
  assert.equal(new Set(gp.tracks).size, 5);
  assert.deepEqual([gp.race, gp.races, gp.table], [0, 5, []]);
  assert.equal(b.room().track, gp.tracks[0]);
  const mine = ['track03', 'track03', 'track01', 'track10', 'track07'];
  a.say({ t: 'config', gpTracks: mine });
  assert.deepEqual(b.room().gp.tracks, mine);
  for (const bad of [['track01'], [...mine, 'track02'], ['track03', 'track03', 'track01', 'track10', 'track99'], 'track01', 5]) {
    a.say({ t: 'config', gpTracks: bad });
    assert.equal(a.last('error').code, 'bad', JSON.stringify(bad));
  }
  a.say({ t: 'config', format: 'cup' }); assert.equal(a.last('error').msg, 'Format: race or gp.');
  b.say({ t: 'config', format: 'race' }); assert.equal(b.last('error').code, 'host');
  a.say({ t: 'config', format: 'race' });
  assert.equal(b.room().format, 'race');
  assert.equal(b.room().gp, undefined);
  assert.equal(b.room().track, 'track01');
});

test('five races: points and money add up, the same racers fly them all, and at the end everything resets', () => {
  const { a, b, c, fly, ready, lobby, join } = gpRoom(['Ana', 'Bo', 'Cy'], { bots: 1 });
  const bot = a.room().players.find(o => o.bot).id, tracks = a.room().gp.tracks;
  a.say({ t: 'start' });
  assert.equal(a.last('start').room.gp.race, 1);
  assert.equal(a.last('start').track, tracks[0]);
  fly([a.id, bot, b.id, c.id], {}, { [a.id]: ['chain', 14], [bot]: ['pass', 5], [c.id]: ['near', 7] });
  let res = c.last('results');
  assert.deepEqual(res.results.map(r => [r.id, r.points, r.prize, r.flash]), [[a.id, 25, 1500, 2800 + 3500], [bot, 18, 1000, 1000 + 1500], [b.id, 15, 500, 0], [c.id, 12, 0, 700 + 500]]);
  assert.deepEqual(res.results.map(r => [r.star, r.underdog]), [[1, undefined], [2, undefined], [undefined, undefined], [3, 1000]]);
  assert.equal(res.track, tracks[0]);
  assert.equal(res.gp.final, false);
  assert.deepEqual(res.gp.table.map(r => [r.id, r.points, r.money, r.places]), [[a.id, 25, 7800, [1]], [bot, 18, 3500, [2]], [b.id, 15, 500, [3]], [c.id, 12, 2200, [4]]]);
  // the shop: next track up, the bot has spent its money already
  let room = a.room();
  assert.equal(room.phase, 'shop');
  assert.equal(room.track, tracks[1]);
  assert.ok(room.players.filter(o => !o.bot).every(o => !o.ready));
  assert.ok(row(room.gp, bot).money < PRICES.armor[0] * 2 && Object.values(row(room.gp, bot).marks).some(n => n > 0));
  assert.equal(lobby.stats().grandsPrix, 1);
  a.say({ t: 'buy', part: 'engine' }); a.say({ t: 'buy', part: 'engine' });
  assert.deepEqual(row(b.room().gp, a.id).marks, { engine: 2, thrusters: 0, armor: 0, boost: 0, nanites: 0 });
  assert.equal(row(b.room().gp, a.id).money, 7800 - 1400 - 2400);
  a.p.room.gp.rows.get(a.id).money = 100;
  a.say({ t: 'buy', part: 'engine' }); assert.equal(a.last('error').code, 'money');
  a.say({ t: 'buy', part: 'lasers' }); assert.equal(a.last('error').code, 'bad');
  // the same racers: nobody joins, nobody changes ship
  a.say({ t: 'set', racer: 'nyla' }); assert.equal(a.last('error').code, 'racing');
  const late = join('Late'); late.say({ t: 'join', code: a.p.room.code }); assert.equal(late.last('error').code, 'racing');
  ready(a, b); assert.equal(a.room().phase, 'shop');
  ready(c); assert.equal(a.last('start').race, 2);
  // the parts go into the next race with everyone's start message
  assert.equal(a.last('start').track, tracks[1]);
  assert.deepEqual(row(b.last('start').room.gp, a.id).marks.engine, 2);
  a.say({ t: 'buy', part: 'armor' }); assert.equal(a.last('error').code, 'noshop');
  for (let n = 2; n <= 5; n++) {
    assert.equal(a.last('start').room.gp.race, n);
    assert.equal(a.last('start').track, tracks[n - 1]);
    fly([b.id, a.id, bot, c.id]);
    if (n < 5) ready();
  }
  res = a.last('results');
  assert.equal(res.gp.final, true);
  assert.deepEqual(res.gp.table.map(r => [r.id, r.points]), [[b.id, 15 + 4 * 25], [a.id, 25 + 4 * 18], [bot, 18 + 4 * 15], [c.id, 5 * 12]]);
  // back in the lobby, still set to a Grand Prix, with nothing left of the last one
  room = a.room();
  assert.deepEqual([room.phase, room.format, room.gp.race, room.gp.table], ['lobby', 'gp', 0, []]);
  assert.deepEqual(room.gp.tracks, tracks);
  assert.equal(lobby.stats().grandsPrix, 0);
  assert.equal(a.all('start').length, 5);
  ready(b, c); a.say({ t: 'start' });
  assert.ok(a.last('start').room.gp.table.every(r => r.points === 0 && r.money === 0 && Object.values(r.marks).every(n => n === 0)));
});

test('between races the clock moves everyone on; a player on their own takes as long as they like', () => {
  const { a, b, fly, ready, clock, lobby } = gpRoom(['Ana', 'Bo'], { bots: 2, limits: { shopMs: 20_000 } });
  const [x, y] = a.room().players.filter(o => o.bot).map(o => o.id);
  a.say({ t: 'start' });
  fly([a.id, b.id, x, y]);
  assert.equal(a.room().gp.shopEndsAt, clock.get() + 20_000);
  ready(a);
  clock.add(19_000); lobby.tick(); assert.equal(a.all('start').length, 1);
  clock.add(1_000); lobby.tick(); assert.equal(a.all('start').length, 2);
  fly([a.id, b.id, x, y]);
  lobby.disconnect(b.p);
  assert.equal(a.room().gp.shopEndsAt, undefined);
  clock.add(3_600_000); lobby.tick(); assert.equal(a.all('start').length, 2);
  ready(a); assert.equal(a.all('start').length, 3);
});

test('a player who leaves keeps their points at the foot of the table; the rest race on, and a waiting shop moves on', () => {
  const { a, b, c, fly, ready } = gpRoom(['Ana', 'Bo', 'Cy']);
  a.say({ t: 'start' });
  fly([a.id, b.id, c.id]);
  ready(b, c);
  a.say({ t: 'leave' }); // the host, and the only one not ready
  assert.equal(b.last('room').room.host, b.id);
  const start = b.last('start');
  assert.equal(start.room.gp.race, 2);
  assert.deepEqual(start.grid.slice().sort(), [b.id, c.id].sort());
  const t = start.room.gp.table;
  assert.deepEqual(t.map(r => [r.id, r.points, !!r.gone]), [[b.id, 18, false], [c.id, 15, false], [a.id, 25, true]]);
  // someone new can't take the seat until it is over
  a.say({ t: 'join', code: b.p.room.code });
  assert.match(a.last('error').msg, /Grand Prix ends/);
  fly([c.id, b.id]);
  assert.deepEqual(b.last('results').gp.table.map(r => [r.id, r.points]), [[c.id, 40], [b.id, 36], [a.id, 25]]);
});

test('called before you finish: nine tenths of the distance still scores, less does not, and both are paid', () => {
  const { a, b, c, fly } = gpRoom(['Ana', 'Bo', 'Cy']);
  a.say({ t: 'start' });
  fly([a.id], { [b.id]: 8200, [c.id]: 8000 });
  const res = a.last('results').results;
  assert.deepEqual(res.map(r => [r.id, r.time === null, r.points, r.prize]), [[a.id, false, 25, 1500], [b.id, true, 18, 1000], [c.id, true, 0, 0]]);
  assert.deepEqual(row(a.room().gp, c.id).places, [0]);
});

test('level on points: most wins first, then second places, then the last race', () => {
  const s = new Series(['track01', 'track02'], ['a', 'b', 'c'].map((id, slot) => ({ id, name: id, racer: 'vex', slot })));
  const set = (id, points, places) => Object.assign(s.rows.get(id), { points, places });
  set('a', 40, [2, 2, 3]); set('b', 40, [1, 0, 3]); set('c', 40, [2, 3, 2]);
  assert.deepEqual(s.table().map(r => r.id), ['b', 'c', 'a']);
  assert.equal(s.buy('a', 'engine'), 'money');
  s.rows.get('a').money = 1e9;
  for (let i = 0; i < PART_MARKS; i++) assert.equal(s.buy('a', 'boost'), null);
  assert.equal(s.buy('a', 'boost'), 'maxed');
  assert.equal(s.buy('nobody', 'boost'), 'bad');
});

test('an older game can\'t be in a Grand Prix: it is told why, and quick match finds it another room', () => {
  const { join } = setup();
  const a = join('Ana'), o = join('Old', OLD);
  assert.equal(o.last('error'), undefined);
  a.say({ t: 'create' });
  o.say({ t: 'join', code: a.p.room.code });
  assert.equal(o.room().players.length, 2); // one race: everyone can fly together
  a.say({ t: 'config', format: 'gp' });
  assert.equal(a.last('error').code, 'oldgame');
  assert.equal(a.room().format, 'race');
  o.say({ t: 'leave' });
  a.say({ t: 'config', format: 'gp' });
  o.say({ t: 'join', code: a.p.room.code });
  assert.equal(o.last('error').code, 'oldgame');
  const q = join('Quick'), r = join('Later');
  q.say({ t: 'quick' }); q.say({ t: 'config', format: 'gp' });
  o.say({ t: 'quick' });
  assert.notEqual(o.p.room, q.p.room);
  r.say({ t: 'quick' });
  assert.ok(r.p.room === q.p.room || r.p.room === o.p.room);
});

test('a public room: a Grand Prix starts by itself once two players are ready, and runs on by itself', () => {
  const { join, lobby, clock } = setup();
  const a = join('Ana'), b = join('Bo');
  a.say({ t: 'quick' }); a.say({ t: 'config', format: 'gp' });
  b.say({ t: 'quick' });
  assert.equal(b.p.room, a.p.room);
  a.say({ t: 'set', ready: true }); b.say({ t: 'set', ready: true });
  assert.equal(a.last('start').room.gp.race, 1);
  clock.add(3000); lobby.tick(); clock.add(60_000);
  for (const o of [a, b]) o.say({ t: 'finish', race: 1, time: 60 });
  assert.equal(a.room().phase, 'shop');
  a.say({ t: 'set', ready: true }); b.say({ t: 'set', ready: true });
  assert.equal(b.last('start').room.gp.race, 2);
});

test('flash: what each move pays, how many count, and that it buys parts but scores nothing', () => {
  const m = noMoves();
  for (let i = 0; i < 5; i++) addMove(m, 'blown');
  assert.equal(m.blown, 3); // crashing on purpose stops paying
  assert.equal(addMove(m, 'constructor'), false); assert.equal(addMove(m, 'loops'), false);
  addMove(m, 'near'); addMove(m, 'chain'); addMove(m, 'trick'); addMove(m, 'pass'); addMove(m, 'wreck');
  assert.equal(flashOf(m), 1500 + 100 + 200 + 50 + 200 + 1000); assert.equal(flashOf(undefined), 0);
  const s = new Series(['track01'], ['a', 'b', 'c'].map((id, slot) => ({ id, name: id, racer: 'vex', slot })));
  const flown = { a: 100, b: 100, c: 50 }, moves = { a: { near: 8 }, b: { near: 10, pass: 9 }, c: { near: 20, chain: 4 } };
  const results = [{ id: 'a', place: 1, time: 60 }, { id: 'b', place: 2, time: 61 }, { id: 'c', place: 3, time: null }];
  s.award(results, id => flown[id], id => moves[id]);
  // level on 2800, so the first award goes to the one who finished ahead; not getting home costs the points and the podium's money, not the flash
  assert.deepEqual(results.map(r => [r.id, r.points, r.prize, r.flash, r.star, !!r.flashiest]), [['a', 25, 1500, 800 + 500, 3, false], ['b', 18, 1000, 2800 + 3500, 1, true], ['c', 0, 0, 2800 + 1500, 2, false]]);
  assert.deepEqual(s.view().table.map(r => [r.id, r.points, r.money, r.flash]), [['a', 25, 2800, 1300], ['b', 18, 7300, 6300], ['c', 0, 5300, 4300]]); // (c is last: ₡1,000 more, and it isn't flash)
  // a race with no flash in it has no flashiest driver
  const dull = [{ id: 'a', place: 1, time: 60 }];
  s.award(dull, () => 100); assert.equal(dull[0].flashiest, undefined); assert.equal(dull[0].star, undefined); assert.equal(dull[0].flash, 0);
});

test('flash comes from each game for the ships it flies, and a wreck is credited to whoever caused it', () => {
  const { a, b, clock, lobby } = gpRoom(['Ana', 'Bo'], { bots: 1 });
  const bot = a.room().players.find(o => o.bot).id;
  a.say({ t: 'start' });
  a.say({ t: 'flash', race: 1, k: 'near' }); // not under way yet
  clock.add(3000); lobby.tick(); clock.add(60_000);
  for (const k of ['near', 'near', 'chain', 'trick', 'trick', 'pass']) a.say({ t: 'flash', race: 1, k });
  a.say({ t: 'flash', race: 1, k: 'pass', as: bot });
  b.say({ t: 'flash', race: 1, k: 'pass', as: bot }); // only the host flies the bots
  b.say({ t: 'flash', race: 1, k: 'wreck' });         // you can't claim a wreck
  b.say({ t: 'flash', race: 7, k: 'near' });
  b.say({ t: 'flash', race: 1, k: 'blown', by: a.id });
  assert.deepEqual(a.last('flash'), { t: 'flash', race: 1, k: 'wreck', who: b.id });
  b.say({ t: 'flash', race: 1, k: 'blown', by: b.id }); // nor credit yourself with your own
  b.say({ t: 'flash', race: 1, k: 'blown', by: bot });
  assert.equal(a.all('flash').length, 1); assert.equal(b.all('flash').length, 0);
  for (const [o, as] of [[b], [a, bot], [a]]) o.say({ t: 'finish', race: 1, time: 60, as });
  const res = a.last('results');
  const by = id => res.results.find(r => r.id === id);
  assert.deepEqual(by(a.id).moves, { near: 2, chain: 1, trick: 2, pass: 1, blown: 0, wreck: 1 });
  assert.equal(by(a.id).flash, 200 + 200 + 100 + 200 + 1000 + 3500); assert.equal(by(a.id).flashiest, true);
  assert.deepEqual(by(b.id).moves, { near: 0, chain: 0, trick: 0, pass: 0, blown: 3, wreck: 0 }); assert.equal(by(b.id).flash, 1500 + 1500);
  assert.deepEqual(by(bot).moves, { near: 0, chain: 0, trick: 0, pass: 1, blown: 0, wreck: 1 });
  assert.deepEqual(res.gp.table.map(r => [r.id, r.points, r.flash]).sort(), res.results.map(r => [r.id, r.points, r.flash]).sort());
  // the next race starts from nothing
  a.say({ t: 'set', ready: true }); b.say({ t: 'set', ready: true });
  assert.deepEqual(a.p.moves, noMoves());
});

test('the fastest lap of a race scores 3 points, wherever they finished; level, whoever finished ahead', () => {
  const s = new Series(['track01', 'track02', 'track03'], ['a', 'b', 'c'].map((id, slot) => ({ id, name: id, racer: 'vex', slot })));
  const race = (laps, times = [60, 61, null]) => {
    const results = ['a', 'b', 'c'].map((id, i) => ({ id, place: i + 1, time: times[i] }));
    s.award(results, id => (id === 'c' ? 50 : 100), () => null, id => laps[id]);
    return results.map(r => [r.points, r.lap, !!r.fastest]);
  };
  // c never got home (no points for the place), but had flown the quickest lap
  assert.deepEqual(race({ a: 31.2, b: 30.9, c: 30.1 }), [[25, 31.2, false], [18, 30.9, false], [3, 30.1, true]]);
  assert.deepEqual(race({ a: 31, b: 30, c: 30 }), [[25, 31, false], [21, 30, true], [0, 30, false]]);
  assert.deepEqual(race({ a: null }), [[25, undefined, false], [18, undefined, false], [0, undefined, false]]);
  assert.deepEqual(s.table().map(r => [r.id, r.points]), [['a', 75], ['b', 57], ['c', 3]]);
});

test('the underdog bonus goes to the lowest total, not to whoever was last in the race, and never to someone who left', () => {
  const s = new Series(['track01', 'track02', 'track03'], ['a', 'b', 'c'].map((id, slot) => ({ id, name: id, racer: 'vex', slot })));
  const race = (...order) => { const results = order.map((id, i) => ({ id, place: i + 1, time: 60 + i })); s.award(results, () => 100); return results.filter(r => r.underdog).map(r => [r.id, r.underdog]); };
  assert.deepEqual(race('a', 'b', 'c'), [['c', 1000]]);
  assert.deepEqual(race('c', 'b', 'a'), [['b', 1000]]); // 43, 36, 40: b was second twice, and has the fewest
  assert.equal(s.rows.get('b').money, 1000 + 1000 + 1000); assert.equal(s.rows.get('b').flash, 0);
  s.retire('b');
  assert.deepEqual(race('a', 'c'), [['c', 1000]]); // 68 and 58; b, with 36, has gone
  s.retire('a'); assert.deepEqual(race('c'), []); // on their own there is nobody to be behind
});

test('laps come from each game for the ships it flies, and have to fit the clock', () => {
  const { a, b, clock, lobby } = gpRoom(['Ana', 'Bo'], { bots: 1 });
  const bot = a.room().players.find(o => o.bot).id, lap = (o, time, more = {}) => o.say({ t: 'lap', race: 1, time, ...more });
  a.say({ t: 'start' });
  lap(a, 20); // not under way yet
  clock.add(3000); lobby.tick();
  clock.add(40_000); lap(a, 40.4); lap(a, 1); lap(b, 40.9); lap(b, 40.1, { as: bot }); lap(a, 41, { as: bot });
  // 30 s later: a lap can't have been much shorter than that, or than any lap can be; and one it only flew part of doesn't count
  clock.add(30_000); lap(b, 3); lap(a, 29.8); lap(a, 16, { as: bot, part: true }); lap(a, 'quick'); lap(b, 29, { race: 9 });
  clock.add(1_000);
  for (const [o, as] of [[a], [b], [a, bot]]) o.say({ t: 'finish', race: 1, time: 71, as });
  const res = a.last('results').results, by = id => res.find(r => r.id === id);
  assert.deepEqual([a.id, b.id, bot].map(id => by(id).lap), [29.8, 28, 41]);
  assert.deepEqual(res.filter(r => r.fastest).map(r => [r.id, r.points]), [[b.id, 18 + 3]]);
  assert.equal(a.last('error'), undefined);
  // the next race starts its laps from nothing
  a.say({ t: 'set', ready: true }); b.say({ t: 'set', ready: true });
  assert.equal(a.p.bestLap, null);
  // a single race doesn't time laps
  const { a: x } = gpRoom(['Cy']); x.say({ t: 'config', format: 'race' }); x.say({ t: 'start' }); x.p.room.phase = 'racing';
  x.say({ t: 'lap', race: 1, time: 40 }); assert.equal(x.last('error'), undefined); assert.equal(x.p.bestLap, null);
});
