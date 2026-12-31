// End to end: the real server on a random port, real WebSocket clients, a whole race.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameServer } from '../src/app.mjs';
import { PROTOCOL_VERSION } from '../src/protocol.mjs';

/** a client that queues what it receives and can wait for a message type */
function client(url) {
  const ws = new WebSocket(url), inbox = [], waiters = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    const i = waiters.findIndex(w => w.type === m.t && w.when(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
  };
  const c = {
    ws,
    open: new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; }),
    send: m => ws.send(JSON.stringify(m)),
    next: (type, when = () => true) => {
      const i = inbox.findIndex(m => m.t === type && when(m));
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { type, when, resolve };
        waiters.push(w);
        setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), 4000).unref();
      });
    },
  };
  return c;
}

test('health and info over plain HTTP', async () => {
  const g = createGameServer({ log: () => {} });
  await new Promise(r => g.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${g.server.address().port}`;
  const h = await (await fetch(base + '/health')).json();
  assert.equal(h.ok, true);
  assert.equal(h.protocol, PROTOCOL_VERSION);
  assert.match(await (await fetch(base + '/')).text(), /SpaceWasters multiplayer server/);
  assert.equal((await fetch(base + '/nope')).status, 404);
  await g.close();
});

test('two players: lobby, synced start, relayed states and effects, results', async () => {
  const g = createGameServer({ log: () => {}, limits: { countdownMs: 300 } });
  // the race tick reads the real LIMITS for its rate; the lobby's countdown is shortened
  await new Promise(r => g.server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${g.server.address().port}/`;
  const a = client(url), b = client(url);
  await Promise.all([a.open, b.open]);
  a.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Ana', racer: 'nyla' });
  b.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Bo' });
  const [wa, wb] = await Promise.all([a.next('welcome'), b.next('welcome')]);
  assert.notEqual(wa.id, wb.id);

  a.send({ t: 'create' });
  const code = (await a.next('room')).room.code;
  b.send({ t: 'join', code });
  await b.next('room', m => m.room?.players.length === 2);
  a.send({ t: 'config', track: 'track05' });
  b.send({ t: 'set', racer: 'k7', ready: true });
  await a.next('room', m => m.room.players.some(p => p.id === wb.id && p.ready));
  a.send({ t: 'start' });
  const [sa, sb] = await Promise.all([a.next('start'), b.next('start')]);
  assert.equal(sa.startAt, sb.startAt);
  assert.equal(sb.track, 'track05');

  // the countdown passes; states flow both ways
  await new Promise(r => setTimeout(r, 350));
  a.send({ t: 'state', race: sa.race, k: 1, d: { p: 0.1, x: 1, y: 2, yw: 0.5, pt: 0, v: 50, l: 0, h: 1, f: 0 } });
  const st = await b.next('states', m => m.p.some(s => s.id === wa.id));
  assert.equal(st.p.find(s => s.id === wa.id).v, 50);

  b.send({ t: 'fx', kind: 'emp', to: [wa.id] });
  assert.equal((await a.next('fx')).from, wb.id);

  b.send({ t: 'finish', race: sa.race, time: 0.2 });
  a.send({ t: 'finish', race: sa.race, time: 0.3 });
  const res = await a.next('results');
  assert.deepEqual(res.results.map(r => r.name), ['Bo', 'Ana']);
  const back = await b.next('room', m => m.room.phase === 'lobby');
  assert.equal(back.room.code, code);

  // a dropped connection leaves the room
  b.ws.close();
  assert.equal((await a.next('left')).id, wb.id);
  a.ws.close();
  await g.close();
});
