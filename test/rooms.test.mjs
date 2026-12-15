import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../src/rooms.mjs';
import { PROTOCOL_VERSION, cleanName, cleanCode } from '../src/protocol.mjs';

/** a lobby on a hand-wound clock, and fake connections that record what they're sent */
function setup(limits = {}) {
  let t = 1_000_000;
  const clock = { get: () => t, add: ms => { t += ms; } };
  let seed = 7;
  const lobby = new Lobby({ now: clock.get, limits, random: () => ((seed = (seed * 16807) % 2147483647) / 2147483647) });
  const join = (name = 'Pilot') => {
    const conn = { out: [], closed: null, sendJson(o) { this.out.push(o); }, close(code, reason) { this.closed = { code, reason }; } };
    const p = lobby.connect(conn);
    const say = m => lobby.receive(p, JSON.stringify(m));
    const last = type => [...conn.out].reverse().find(m => m.t === type);
    const all = type => conn.out.filter(m => m.t === type);
    say({ t: 'hello', v: PROTOCOL_VERSION, name });
    return { p, conn, say, last, all };
  };
  return { lobby, clock, join };
}

test('names and codes are cleaned', () => {
  assert.equal(cleanName('  <b>Vex</b>  the   Great!!!  '), 'bVexb the Great');
  assert.equal(cleanName(''), 'Waster');
  assert.equal(cleanName('x'.repeat(40)).length, 16);
  assert.equal(cleanCode(' ab-c9 x'), 'ABC9');
});

test('hello is required, and a different protocol version is turned away', () => {
  const { lobby } = setup();
  const conn = { out: [], closed: null, sendJson(o) { this.out.push(o); }, close(c) { this.closed = c; } };
  const p = lobby.connect(conn);
  lobby.receive(p, JSON.stringify({ t: 'quick' }));
  assert.equal(conn.out.at(-1).code, 'hello');
  lobby.receive(p, JSON.stringify({ t: 'hello', v: 999 }));
  assert.equal(conn.out.at(-1).code, 'version');
  assert.equal(conn.closed, 1008);
});

test('welcome gives an id and the server clock; ping echoes', () => {
  const { join, clock } = setup();
  const a = join('Ana');
  assert.equal(a.last('welcome').id, a.p.id);
  assert.equal(a.last('welcome').s, clock.get());
  a.say({ t: 'ping', c: 42 });
  assert.deepEqual(a.last('pong'), { t: 'pong', c: 42, s: clock.get() });
});

test('bad JSON and unknown messages get errors, not crashes', () => {
  const { join, lobby } = setup();
  const a = join();
  lobby.receive(a.p, '{nope');
  assert.equal(a.last('error').code, 'bad');
  a.say({ t: 'explode' });
  assert.equal(a.last('error').code, 'bad');
  a.say({ t: 'state', d: { p: 'x' } });
  a.say({ t: 'finish' });
});

test('create a private room and join it by code; the host passes on when they leave', () => {
  const { join, lobby } = setup();
  const a = join('Ana'), b = join('Bo');
  a.say({ t: 'create' });
  const code = a.last('room').room.code;
  assert.match(code, /^[A-Z2-9]{4}$/);
  assert.equal(a.last('room').room.public, false);
  b.say({ t: 'join', code: code.toLowerCase() });
  const r = b.last('room').room;
  assert.equal(r.players.length, 2);
  assert.equal(r.host, a.p.id);
  assert.deepEqual(r.players.map(o => o.slot), [0, 1]);
  a.say({ t: 'leave' });
  assert.equal(b.last('left').id, a.p.id);
  assert.equal(b.last('room').room.host, b.p.id);
  b.say({ t: 'leave' });
  assert.equal(lobby.rooms.size, 0);
});

test('joining: unknown code, full room, mid-race', () => {
  const { join } = setup({ roomSize: 2 });
  const a = join(), b = join(), c = join();
  c.say({ t: 'join', code: 'ZZZZ' });
  assert.equal(c.last('error').code, 'noroom');
  a.say({ t: 'create' });
  const code = a.last('room').room.code;
  b.say({ t: 'join', code });
  c.say({ t: 'join', code });
  assert.equal(c.last('error').code, 'roomfull');
  b.say({ t: 'leave' });
  a.say({ t: 'start' });
  c.say({ t: 'join', code });
  assert.equal(c.last('error').code, 'racing');
});

test('quick match fills the busiest public room before opening a new one', () => {
  const { join, lobby } = setup({ roomSize: 3 });
  const ps = Array.from({ length: 4 }, (_, i) => join('P' + i));
  ps.forEach(p => p.say({ t: 'quick' }));
  const codes = ps.map(p => p.p.room.code);
  assert.equal(codes[0], codes[1]);
  assert.equal(codes[1], codes[2]);
  assert.notEqual(codes[3], codes[0]);
  assert.equal(lobby.rooms.size, 2);
  // private rooms are never quick-matched into
  const { join: join2 } = setup();
  const h = join2(), q = join2();
  h.say({ t: 'create' });
  q.say({ t: 'quick' });
  assert.notEqual(q.p.room.code, h.p.room.code);
});

test('only the host picks the track and starts, and only once everyone is ready', () => {
  const { join } = setup();
  const a = join(), b = join();
  a.say({ t: 'create' });
  b.say({ t: 'join', code: a.p.room.code });
  b.say({ t: 'config', track: 'track03' });
  assert.equal(b.last('error').code, 'host');
  a.say({ t: 'config', track: 'track99' });
  assert.equal(a.last('error').code, 'bad');
  a.say({ t: 'config', track: 'track03' });
  assert.equal(b.last('room').room.track, 'track03');
  b.say({ t: 'start' });
  assert.equal(b.last('error').code, 'host');
  a.say({ t: 'start' });
  assert.equal(a.last('error').code, 'notready');
  b.say({ t: 'set', racer: 'grokk', ready: true, name: 'Big B' });
  const seen = a.last('room').room.players.find(o => o.id === b.p.id);
  assert.deepEqual([seen.racer, seen.ready, seen.name], ['grokk', true, 'Big B']);
  b.say({ t: 'set', racer: 'nobody' });
  assert.equal(b.p.racer, 'grokk');
  a.say({ t: 'start' });
  const s = b.last('start');
  assert.equal(s.track, 'track03');
  assert.equal(s.grid.length, 2);
  assert.deepEqual(new Set(s.grid), new Set([a.p.id, b.p.id]));
  assert.ok(s.startAt > s.s);
});

test('a public room starts by itself when two or more are all ready', () => {
  const { join } = setup();
  const a = join(), b = join();
  a.say({ t: 'quick' }); b.say({ t: 'quick' });
  a.say({ t: 'set', ready: true });
  assert.equal(a.all('start').length, 0);
  b.say({ t: 'set', ready: true });
  assert.equal(a.all('start').length, 1);
  assert.equal(b.p.room.phase, 'countdown');
});

/** two players in a room, the race started and past GO */
function racing(limits) {
  const env = setup({ countdownMs: 3000, ...limits });
  const a = env.join('Ana'), b = env.join('Bo'), c = env.join('Cy');
  a.say({ t: 'create' });
  b.say({ t: 'join', code: a.p.room.code });
  c.say({ t: 'join', code: a.p.room.code });
  b.say({ t: 'set', ready: true }); c.say({ t: 'set', ready: true });
  a.say({ t: 'start' });
  const race = a.last('start').race;
  env.clock.add(3000);
  env.lobby.tick();
  return { ...env, a, b, c, race, room: a.p.room };
}

test('ship states are relayed on the tick, only known numeric fields, only fresh ones', () => {
  const { a, b, c, lobby, race, clock } = racing();
  assert.equal(a.p.room.phase, 'racing');
  a.say({ t: 'state', race, k: 1, d: { p: 0.25, x: 1.5, y: -2, yw: 0.1, pt: 0, v: 88, l: 0, h: 0.75, f: 5, evil: '<script>' } });
  b.say({ t: 'state', race: race + 1, d: { p: 9 } }); // a stale race: ignored
  clock.add(50);
  lobby.tick();
  const st = c.last('states');
  assert.equal(st.p.length, 1);
  assert.deepEqual(st.p[0], { id: a.p.id, k: 1, p: 0.25, x: 1.5, y: -2, yw: 0.1, pt: 0, v: 88, l: 0, h: 0.75, f: 5 });
  const before = c.all('states').length;
  lobby.tick();
  assert.equal(c.all('states').length, before, 'nothing new, nothing sent');
});

test('effects go only to the players they name', () => {
  const { a, b, c } = racing();
  a.say({ t: 'fx', kind: 'emp', to: [b.p.id, a.p.id, 'nobody'] });
  assert.deepEqual(b.last('fx'), { t: 'fx', kind: 'emp', from: a.p.id, a: 0, b: 0 });
  assert.equal(a.all('fx').length, 0);
  assert.equal(c.all('fx').length, 0);
  a.say({ t: 'fx', kind: 'nuke', to: [c.p.id] });
  assert.equal(c.all('fx').length, 0);
});

test('the race ends when everyone finishes; results rank by time, the room goes back to the lobby', () => {
  const { a, b, c, race, clock, room } = racing();
  clock.add(60_000);
  b.say({ t: 'finish', race, time: 59.9 });
  assert.equal(a.last('finished').place, 1);
  clock.add(1000);
  a.say({ t: 'finish', race, time: 60.5 });
  a.say({ t: 'finish', race, time: 1 }); // a second finish is ignored
  clock.add(2000);
  c.say({ t: 'finish', race, time: 2 }); // can't claim a time it couldn't have done: clamped
  const res = a.last('results').results;
  assert.deepEqual(res.map(r => r.id), [b.p.id, a.p.id, c.p.id]);
  assert.ok(res[2].time >= 61);
  assert.equal(room.phase, 'lobby');
  assert.ok(a.last('room').room.players.every(o => !o.ready));
});

test('stragglers: the race is called a while after the first finish, ranked by progress', () => {
  const { a, b, c, race, clock, lobby } = racing({ finishWindowMs: 10_000 });
  b.say({ t: 'state', race, d: { p: 2.4 } });
  c.say({ t: 'state', race, d: { p: 2.8 } });
  clock.add(30_000);
  a.say({ t: 'finish', race, time: 30 });
  clock.add(9_000); lobby.tick();
  assert.equal(a.all('results').length, 0);
  clock.add(1_000); lobby.tick();
  const res = a.last('results').results;
  assert.deepEqual(res.map(r => [r.id, r.place, r.time === null]), [[a.p.id, 1, false], [c.p.id, 2, true], [b.p.id, 3, true]]);
});

test('a player who drops mid-race no longer holds it up', () => {
  const { a, b, c, race, clock, lobby } = racing();
  clock.add(40_000);
  a.say({ t: 'finish', race, time: 40 });
  b.say({ t: 'finish', race, time: 40.2 });
  assert.equal(a.all('results').length, 0);
  lobby.disconnect(c.p);
  assert.equal(a.last('results').results.length, 2);
});

test('flooding is cut off', () => {
  const { join } = setup({ messagesPerSecond: 5 });
  const a = join();
  for (let i = 0; i < 20; i++) a.say({ t: 'ping', c: i });
  assert.equal(a.all('pong').length, 4, 'the hello used one of the five');
  assert.equal(a.last('error').code, 'rate');
});
