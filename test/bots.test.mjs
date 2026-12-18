import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../src/rooms.mjs';
import { BOT_ROSTER, PROTOCOL_VERSION } from '../src/protocol.mjs';

/** a lobby on a hand-wound clock, and fake connections (speaking protocol `v`) that record what they're sent */
function setup(limits = {}) {
  let t = 1_000_000;
  const clock = { get: () => t, add: ms => { t += ms; } };
  let seed = 11;
  const lobby = new Lobby({ now: clock.get, limits: { countdownMs: 3000, ...limits }, random: () => ((seed = (seed * 16807) % 2147483647) / 2147483647) });
  const join = (name = 'Pilot', v = PROTOCOL_VERSION) => {
    const conn = { out: [], closed: null, sendJson(o) { this.out.push(o); }, close(code, reason) { this.closed = { code, reason }; } };
    const p = lobby.connect(conn);
    const say = m => lobby.receive(p, JSON.stringify(m));
    const last = type => [...conn.out].reverse().find(m => m.t === type);
    const all = type => conn.out.filter(m => m.t === type);
    say({ t: 'hello', v, name });
    return { p, conn, say, last, all };
  };
  return { lobby, clock, join };
}
const botsIn = room => room.players.filter(o => o.bot);

test('the host asks for bots: they join the room as ready racers with names and ships of their own', () => {
  const { join } = setup();
  const a = join('Ana'), b = join('Bo');
  a.say({ t: 'create' });
  b.say({ t: 'join', code: a.p.room.code });
  b.say({ t: 'config', bots: 3 });
  assert.equal(b.last('error').code, 'host');
  a.say({ t: 'config', bots: 3, botLevel: 'hard' });
  const r = b.last('room').room;
  assert.equal(r.bots, 3);
  assert.equal(r.botLevel, 'hard');
  const bots = botsIn(r);
  assert.equal(bots.length, 3);
  assert.ok(bots.every(o => o.ready && /^b/.test(o.id)));
  assert.equal(new Set(bots.map(o => o.name)).size, 3);
  assert.ok(bots.every(o => BOT_ROSTER.some(x => x.name === o.name && x.racer === o.racer)));
  // Ana and Bo are both Vex by default: the bots fly the other three ships
  assert.deepEqual(bots.map(o => o.racer).sort(), ['grokk', 'k7', 'nyla']);
  assert.deepEqual(r.players.map(o => o.slot), [0, 1, 2, 3, 4]);
  for (const bad of [8, -1, 1.5, 'x']) {
    a.say({ t: 'config', bots: bad });
    assert.equal(a.last('error').code, 'bad', String(bad));
  }
  a.say({ t: 'config', botLevel: 'godlike' });
  assert.equal(a.last('error').code, 'bad');
  a.say({ t: 'config' });
  assert.equal(a.last('error').code, 'bad');
  a.say({ t: 'config', bots: 0 });
  assert.equal(botsIn(b.last('room').room).length, 0);
});

test('bots give their seats to players who join, and take them back when players leave', () => {
  const { join } = setup({ roomSize: 4 });
  const a = join('Ana'), b = join('Bo'), c = join('Cy');
  a.say({ t: 'create' });
  a.say({ t: 'config', bots: 3 });
  assert.equal(botsIn(a.last('room').room).length, 3);
  b.say({ t: 'join', code: a.p.room.code });
  c.say({ t: 'join', code: a.p.room.code });
  let r = a.last('room').room;
  assert.equal(r.players.length, 4);
  assert.equal(botsIn(r).length, 1);
  assert.equal(new Set(r.players.map(o => o.slot)).size, 4);
  c.say({ t: 'leave' });
  r = a.last('room').room;
  assert.equal(botsIn(r).length, 2);
  assert.equal(r.players.length, 4);
});

test('a version-1 game still gets in, sees bots as players, and never flies them', () => {
  const { join, lobby } = setup();
  const old = join('Old', 1);
  assert.equal(old.last('welcome').v, 1);
  const tooNew = join('Next', PROTOCOL_VERSION + 1);
  assert.equal(tooNew.last('error').code, 'version');
  const a = join('Ana');
  a.say({ t: 'create' });
  a.say({ t: 'config', bots: 2 });
  old.say({ t: 'join', code: a.p.room.code });
  assert.equal(old.last('room').room.players.length, 4);
  // the old game becomes host: it can't fly bots, so they go
  a.say({ t: 'leave' });
  assert.equal(old.last('room').room.host, old.p.id);
  assert.equal(botsIn(old.last('room').room).length, 0);
  // an old host asking for bots gets none
  const { join: join2 } = setup();
  const o2 = join2('Old', 1);
  o2.say({ t: 'create' });
  o2.say({ t: 'config', bots: 3 });
  assert.equal(botsIn(o2.last('room').room).length, 0);
  assert.equal(lobby.stats().bots, 0);
});

/** Ana hosts with two bots, Bo races too; the race is past GO */
function racing(limits) {
  const env = setup(limits);
  const a = env.join('Ana'), b = env.join('Bo');
  a.say({ t: 'create' });
  a.say({ t: 'config', bots: 2 });
  b.say({ t: 'join', code: a.p.room.code });
  b.say({ t: 'set', ready: true });
  a.say({ t: 'start' });
  const start = b.last('start');
  const [x, y] = botsIn(start.room).map(o => o.id);
  env.clock.add(3000);
  env.lobby.tick();
  return { ...env, a, b, x, y, race: start.race, start, room: a.p.room };
}

test('bots are on the grid; the host reports them with its own ship and gets only the others back', () => {
  const { a, b, x, y, race, start, lobby, clock } = racing();
  assert.deepEqual(new Set(start.grid), new Set([a.p.id, b.p.id, x, y]));
  assert.equal(lobby.stats().bots, 2);
  a.say({ t: 'state', race, k: 7, d: { p: 10 }, bots: [{ id: x, d: { p: 12, v: 90, evil: 1 } }, { id: y, d: { p: 8 } }, { id: 'p999', d: { p: 1 } }, null] });
  b.say({ t: 'state', race, k: 3, d: { p: 11 }, bots: [{ id: x, d: { p: 500 } }] }); // not the host: its bot report is ignored
  clock.add(50); lobby.tick();
  const seen = b.last('states').p;
  assert.deepEqual(seen.map(s => s.id).sort(), [a.p.id, b.p.id, x, y].sort());
  assert.deepEqual(seen.find(s => s.id === x), { id: x, k: 7, p: 12, x: 0, y: 0, yw: 0, pt: 0, v: 90, l: 0, h: 1, f: 0 });
  assert.deepEqual(a.last('states').p.map(s => s.id).sort(), [a.p.id, b.p.id].sort(), 'the host flies the bots: not sent back');
  // only bots changed: the host gets nothing, the others get the bots
  const before = a.all('states').length;
  a.say({ t: 'state', race, k: 8, bots: [{ id: y, d: { p: 30 } }] });
  clock.add(50); lobby.tick();
  assert.equal(a.all('states').length, before);
  assert.deepEqual(b.last('states').p.map(s => s.id), [y]);
});

test('EMPs: a player\'s pulse on a bot goes to the host; the host can pulse as a bot', () => {
  const { a, b, x, y } = racing();
  b.say({ t: 'fx', kind: 'emp', to: [a.p.id, x, y] });
  const got = a.all('fx');
  assert.deepEqual(got, [
    { t: 'fx', kind: 'emp', from: b.p.id, a: 0, b: 0 },
    { t: 'fx', kind: 'emp', from: b.p.id, a: 0, b: 0, to: x },
    { t: 'fx', kind: 'emp', from: b.p.id, a: 0, b: 0, to: y },
  ]);
  a.say({ t: 'fx', kind: 'emp', as: x, to: [b.p.id, y] });
  assert.deepEqual(b.last('fx'), { t: 'fx', kind: 'emp', from: x, a: 0, b: 0 });
  assert.equal(a.all('fx').length, 3, 'the host flies the bot it hit: nothing comes back');
  b.say({ t: 'fx', kind: 'emp', as: x, to: [a.p.id] });
  assert.equal(a.all('fx').length, 3, 'only the host speaks for bots');
});

test('bot finishes: only the host reports them; places count bots; the straggler clock waits for a player', () => {
  const { a, b, x, y, race, clock, lobby } = racing({ finishWindowMs: 10_000 });
  clock.add(50_000);
  b.say({ t: 'finish', race, time: 1, as: x });
  assert.equal(a.all('finished').length, 0);
  a.say({ t: 'finish', race, time: 49.8, as: x });
  assert.deepEqual(b.last('finished'), { t: 'finished', id: x, time: 49.8, place: 1 });
  a.say({ t: 'finish', race, time: 49.9, as: x }); // once only
  assert.equal(b.all('finished').length, 1);
  // a bot finishing first doesn't start the 10 s window on the players
  clock.add(20_000); lobby.tick();
  assert.equal(a.all('results').length, 0);
  b.say({ t: 'finish', race, time: 70 });
  assert.equal(a.last('finished').place, 2);
  a.say({ t: 'state', race, k: 9, d: { p: 3 }, bots: [{ id: y, d: { p: 40 } }] });
  clock.add(10_000); lobby.tick();
  const res = a.last('results').results;
  assert.deepEqual(res.map(r => [r.id, r.place, r.time !== null, !!r.bot]), [[x, 1, true, true], [b.p.id, 2, true, false], [y, 3, false, true], [a.p.id, 4, false, false]]);
});

test('once every player is home, bots still flying get a few seconds, then the race is called', () => {
  const { a, b, x, y, race, clock, lobby } = racing({ botGraceMs: 5_000 });
  clock.add(40_000);
  a.say({ t: 'finish', race, time: 40 });
  b.say({ t: 'finish', race, time: 40.5 });
  a.say({ t: 'finish', race, time: 41, as: x });
  clock.add(4_000); lobby.tick();
  assert.equal(a.all('results').length, 0);
  clock.add(1_000); lobby.tick();
  const res = a.last('results').results;
  assert.deepEqual(res.map(r => r.id), [a.p.id, b.p.id, x, y]);
  assert.equal(res[3].time, null);
  // every bot home with the players: no wait at all
  const env = racing();
  env.clock.add(40_000);
  env.a.say({ t: 'finish', race: env.race, time: 39, as: env.x });
  env.a.say({ t: 'finish', race: env.race, time: 39.5, as: env.y });
  env.a.say({ t: 'finish', race: env.race, time: 40 });
  assert.equal(env.a.all('results').length, 0);
  env.b.say({ t: 'finish', race: env.race, time: 41 });
  assert.equal(env.a.all('results').length, 1);
});

test('the host leaves mid-race: the next host flies the bots on', () => {
  const { a, b, x, y, race, clock, lobby } = racing();
  lobby.disconnect(a.p);
  const r = b.last('room').room;
  assert.equal(r.host, b.p.id);
  assert.equal(botsIn(r).length, 2);
  assert.ok(!b.all('left').some(m => m.id === x || m.id === y));
  b.say({ t: 'state', race, k: 1, d: { p: 50 }, bots: [{ id: x, d: { p: 60 } }] });
  clock.add(50); lobby.tick();
  assert.deepEqual(b.last('states').p.map(s => s.id), [b.p.id], 'the new host gets its bots no more');
  b.say({ t: 'finish', race, time: 70, as: x });
  assert.equal(b.last('finished').id, x);
});

test('the host leaves mid-race and only a version-1 game is left: the bots retire', () => {
  const env = setup();
  const a = env.join('Ana'), old = env.join('Old', 1);
  a.say({ t: 'create' });
  a.say({ t: 'config', bots: 2 });
  old.say({ t: 'join', code: a.p.room.code });
  old.say({ t: 'set', ready: true });
  a.say({ t: 'start' });
  const ids = botsIn(old.last('start').room).map(o => o.id);
  env.clock.add(3000); env.lobby.tick();
  env.lobby.disconnect(a.p);
  assert.deepEqual(old.all('left').map(m => m.id), [a.p.id, ...ids]);
  assert.equal(botsIn(old.last('room').room).length, 0);
  env.clock.add(30_000);
  old.say({ t: 'finish', race: old.last('start').race, time: 33 });
  assert.deepEqual(old.last('results').results.map(r => r.id), [old.p.id]);
});

test('a host on their own can race the bots', () => {
  const { join, clock, lobby } = setup();
  const a = join('Solo');
  a.say({ t: 'create' });
  a.say({ t: 'config', bots: 7, botLevel: 'easy' });
  assert.equal(botsIn(a.last('room').room).length, 7);
  a.say({ t: 'start' });
  const s = a.last('start');
  assert.equal(s.grid.length, 8);
  clock.add(3000); lobby.tick();
  clock.add(60_000);
  a.say({ t: 'finish', race: s.race, time: 60 });
  clock.add(10_000); lobby.tick();
  const res = a.last('results').results;
  assert.equal(res.length, 8);
  assert.equal(res[0].id, a.p.id);
  // back in the lobby with the same bots asked for
  assert.equal(botsIn(a.last('room').room).length, 7);
});
