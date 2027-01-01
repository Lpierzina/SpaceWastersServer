// Voice chat: who is in it, and what the server passes on between two players' games.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lobby } from '../src/rooms.mjs';
import { DEFAULT_ICE, PROTOCOL_VERSION, iceServers } from '../src/protocol.mjs';

function setup(limits = {}) {
  let t = 1_000_000;
  const lobby = new Lobby({ now: () => t, limits });
  const join = (name = 'Pilot') => {
    const conn = { out: [], sendJson(o) { this.out.push(o); }, close() {} };
    const p = lobby.connect(conn);
    const say = m => { t += 50; lobby.receive(p, JSON.stringify(m)); };
    const last = type => conn.out.findLast(m => m.t === type);
    const all = type => conn.out.filter(m => m.t === type);
    say({ t: 'hello', v: PROTOCOL_VERSION, name });
    return { p, conn, say, last, all, id: p.id, seen: id => last('room').room.players.find(o => o.id === id) };
  };
  /** friends in one private room */
  const room = (...names) => {
    const all = names.map(join);
    all[0].say({ t: 'create' });
    const { code } = all[0].last('room').room;
    for (const o of all.slice(1)) o.say({ t: 'join', code });
    return all;
  };
  return { lobby, join, room };
}

test('the welcome says what a game needs to connect to another', () => {
  const { join } = setup();
  assert.deepEqual(join().last('welcome').voice, { ice: DEFAULT_ICE });
});

test('nobody is in the voice chat until they join it; everyone in the room sees who is, and whose microphone is on', () => {
  const [a, b] = setup().room('Ana', 'Bo');
  assert.equal('voice' in b.seen(a.id), false);
  a.say({ t: 'voice', on: true, mic: true });
  assert.ok(b.seen(a.id).voice > 0); assert.equal(b.seen(a.id).mic, true);
  assert.equal('voice' in b.seen(b.id), false);
  a.say({ t: 'voice', mic: false });
  assert.equal(b.seen(a.id).mic, false);
  const n = b.seen(a.id).voice, rooms = b.all('room').length;
  a.say({ t: 'voice', on: true, mic: false }); // (in it already, and nothing new)
  assert.equal(b.all('room').length, rooms);
  a.say({ t: 'voice', on: false });
  assert.equal('voice' in b.seen(a.id), false);
  a.say({ t: 'voice', on: true });
  assert.ok(b.seen(a.id).voice > n, 'a new number each time');
});

test('a message for one player reaches that one only, and only while both are in the chat', () => {
  const [a, b, c] = setup().room('Ana', 'Bo', 'Cy');
  const d = { c: 1, sdp: { type: 'offer', sdp: 'v=0' } };
  for (const o of [a, b, c]) o.say({ t: 'voice', on: true });
  const nb = a.seen(b.id).voice, na = b.seen(a.id).voice;
  a.say({ t: 'voice', to: b.id, n: nb, d });
  assert.deepEqual(b.all('voice'), [{ t: 'voice', from: a.id, n: na, d }]);
  assert.equal(c.all('voice').length, 0);
  // meant for the time before they left and came back
  b.say({ t: 'voice', on: false });
  a.say({ t: 'voice', to: b.id, n: nb, d });
  b.say({ t: 'voice', on: true });
  a.say({ t: 'voice', to: b.id, n: nb, d });
  assert.equal(b.all('voice').length, 1);
  // not in the chat yourself, to yourself, to nobody, and nonsense
  a.say({ t: 'voice', on: false });
  a.say({ t: 'voice', to: b.id, n: a.seen(b.id).voice, d });
  b.say({ t: 'voice', to: b.id, n: b.seen(b.id).voice, d });
  c.say({ t: 'voice', to: 'p999', n: 1, d });
  c.say({ t: 'voice', to: b.id, n: c.seen(b.id).voice, d: 'hello' });
  c.say({ t: 'voice', to: b.id, n: c.seen(b.id).voice });
  assert.equal(b.all('voice').length, 1);
  assert.equal([a, b, c].some(o => o.last('error')), false);
});

test('players in another room are out of reach', () => {
  const s = setup(), [a, b] = s.room('Ana', 'Bo'), [x] = s.room('Xi');
  for (const o of [a, b, x]) o.say({ t: 'voice', on: true });
  x.say({ t: 'voice', to: a.id, n: a.seen(a.id).voice, d: { c: 1 } });
  assert.equal(a.all('voice').length, 0);
});

test('a quick match has no voice chat', () => {
  const { join } = setup(), a = join(), b = join();
  a.say({ t: 'quick' }); b.say({ t: 'quick' });
  a.say({ t: 'voice', on: true });
  assert.equal(a.last('error').code, 'voice');
  assert.equal('voice' in b.seen(a.id), false);
  const c = join(); c.say({ t: 'voice', on: true });
  assert.equal(c.last('error').code, 'noroom');
});

test('it goes on through a race, and ends with the room', () => {
  const s = setup(), [a, b] = s.room('Ana', 'Bo');
  a.say({ t: 'voice', on: true }); b.say({ t: 'set', ready: true }); a.say({ t: 'start' });
  assert.ok(b.last('start').room.players.find(o => o.id === a.id).voice > 0);
  b.say({ t: 'voice', on: true, mic: false }); // (you can join while racing)
  assert.equal(a.seen(b.id).mic, false); assert.equal(s.lobby.stats().talking, 2);
  b.say({ t: 'leave' });
  assert.equal(s.lobby.stats().talking, 1);
  b.say({ t: 'create' });
  assert.equal('voice' in b.seen(b.id), false);
  assert.equal(a.seen(b.id), undefined);
});

test('the ICE_SERVERS setting: a list, or a mistake worth saying', () => {
  assert.equal(iceServers(''), DEFAULT_ICE);
  assert.deepEqual(iceServers('[{"urls":"stun:a:1"},{"urls":["turn:b:2"],"username":"u","credential":"c","more":1}]'),
    [{ urls: ['stun:a:1'] }, { urls: ['turn:b:2'], username: 'u', credential: 'c' }]);
  assert.deepEqual(iceServers('[]'), []);
  for (const bad of ['{', '{}', '[1]', '[{}]', '[{"urls":"http://a"}]', '[{"urls":[]}]']) assert.throws(() => iceServers(bad));
});
