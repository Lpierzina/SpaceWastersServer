// The HTTP long-polling transport: sessions, long polls, acks and retries, and a race between a polling player and a
// WebSocket player on the real server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGameServer } from '../src/app.mjs';
import { PollConnection } from '../src/poll.mjs';
import { PROTOCOL_VERSION } from '../src/protocol.mjs';

async function boot(limits = {}) {
  const g = createGameServer({ log: () => {}, limits });
  await new Promise(r => g.server.listen(0, '127.0.0.1', r));
  const port = g.server.address().port;
  return { g, base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/` };
}

const post = async (base, body, path = '/poll') => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
  return { status: r.status, cors: r.headers.get('access-control-allow-origin'), body: await r.json() };
};

/** a polling client: a receive loop that acks, numbered sends, and waiting for a message type */
function poller(base) {
  let sid = '', ack = 0, n = 0, stopped = false;
  const inbox = [], waiters = [];
  const deliver = list => {
    for (const { n: k, m } of list) {
      if (k <= ack) continue;
      ack = k;
      const msg = JSON.parse(m);
      const i = waiters.findIndex(w => w.type === msg.t);
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg); else inbox.push(msg);
    }
  };
  const loop = async () => {
    while (!stopped) {
      const r = await post(base, { sid, ack, wait: 2000 });
      deliver(r.body.in || []);
      if (r.body.closed) return;
    }
  };
  return {
    async open() { const r = await post(base, {}); sid = r.body.sid; deliver(r.body.in); loop(); return r; },
    send: m => post(base, { sid, out: [{ n: ++n, m: JSON.stringify(m) }] }),
    next: type => {
      const i = inbox.findIndex(m => m.t === type);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        waiters.push({ type, resolve });
        setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), 4000).unref();
      });
    },
    bye: () => { stopped = true; return post(base, { sid, bye: true }); },
    get sid() { return sid; },
  };
}

test('a session: hello, welcome over a long poll, CORS, and leaving', async () => {
  const { g, base } = await boot();
  try {
    const p = poller(base);
    const opened = await p.open();
    assert.equal(opened.status, 200);
    assert.equal(opened.cors, '*');
    assert.ok(p.sid.length >= 16);
    await p.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Poll', racer: 'nyla' });
    const w = await p.next('welcome');
    assert.equal(w.name, 'Poll');
    assert.equal(g.lobby.players.size, 1);
    const pong = (await p.send({ t: 'ping', c: 5 }), await p.next('pong'));
    assert.equal(pong.c, 5);
    await p.bye();
    assert.equal(g.lobby.players.size, 0);
    // an unknown session is told it's over
    const gone = await post(base, { sid: p.sid, ack: 0, wait: 0 });
    assert.equal(gone.body.closed.code, 4404);
    // only POST
    assert.equal((await fetch(base + '/poll')).status, 405);
    const pre = await fetch(base + '/poll', { method: 'OPTIONS' });
    assert.match(pre.headers.get('access-control-allow-methods'), /POST/);
  } finally { await g.close(); }
});

test('acks: unacked messages come again; a resent message is handled once', async () => {
  const { g, base } = await boot();
  try {
    const { body: { sid } } = await post(base, {});
    const hello = { n: 1, m: JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Ack', racer: 'vex' }) };
    await post(base, { sid, out: [hello] });
    await post(base, { sid, out: [hello] }); // a retry of the same send
    const first = await post(base, { sid, ack: 0, wait: 1000 });
    assert.equal(first.body.in.length, 1, 'one welcome, not two');
    assert.equal(JSON.parse(first.body.in[0].m).t, 'welcome');
    // the response was "lost": polling again with the old ack gets it again
    const again = await post(base, { sid, ack: 0, wait: 0 });
    assert.deepEqual(again.body.in, first.body.in);
    // acked: gone, and a poll with nothing to say waits, then answers empty
    const t0 = Date.now();
    const empty = await post(base, { sid, ack: first.body.in[0].n, wait: 300 });
    assert.deepEqual(empty.body.in, []);
    assert.ok(Date.now() - t0 >= 250);
  } finally { await g.close(); }
});

test('a held poll answers as soon as a message arrives', async () => {
  const c = new PollConnection();
  let got = null;
  c.poll(5000, r => { got = r; });
  assert.equal(got, null);
  c.sendJson({ t: 'a' }); c.sendJson({ t: 'b' });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(got.in.map(x => JSON.parse(x.m).t), ['a', 'b']);
  // closing answers a held poll with the reason
  let last = null;
  c.ack(2);
  c.poll(5000, r => { last = r; });
  c.close(1008, 'too many messages');
  assert.deepEqual(last.closed, { code: 1008, reason: 'too many messages' });
});

test('a polling player and a WebSocket player share a room and race', async () => {
  const { g, base, ws } = await boot({ countdownMs: 200 });
  const sock = new WebSocket(ws);
  try {
    const wsInbox = [];
    const wsNext = type => new Promise((resolve, reject) => {
      const i = wsInbox.findIndex(m => m.t === type);
      if (i >= 0) return resolve(wsInbox.splice(i, 1)[0]);
      const h = e => { const m = JSON.parse(e.data); if (m.t === type) { sock.removeEventListener('message', h); resolve(m); } };
      sock.addEventListener('message', h);
      setTimeout(() => reject(new Error('ws timed out waiting for ' + type)), 4000).unref();
    });
    await new Promise((res, rej) => { sock.onopen = res; sock.onerror = rej; });
    sock.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Sock', racer: 'vex' }));
    await wsNext('welcome');

    const p = poller(base);
    await p.open();
    await p.send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Poll', racer: 'grokk' });
    const pw = await p.next('welcome');

    sock.send(JSON.stringify({ t: 'create' }));
    const room = await wsNext('room');
    await p.send({ t: 'join', code: room.room.code });
    const joined = await p.next('room');
    assert.equal(joined.room.players.length, 2);

    sock.send(JSON.stringify({ t: 'set', ready: true }));
    await p.send({ t: 'set', ready: true });
    sock.send(JSON.stringify({ t: 'start' }));
    const [sa, sb] = await Promise.all([wsNext('start'), p.next('start')]);
    assert.equal(sa.startAt, sb.startAt);

    // the polling player's state reaches the WebSocket player
    await new Promise(r => setTimeout(r, 250));
    await p.send({ t: 'state', race: sb.race, k: 1, d: { p: 0.1, x: 1, y: 2, yw: 0, pt: 0, v: 50, l: 0, h: 1, f: 0 } });
    const states = await wsNext('states');
    assert.equal(states.p.length, 1);
    assert.equal(states.p[0].id, pw.id);
    assert.equal(states.p[0].x, 1);
    await p.bye();
  } finally { sock.close(); await g.close(); }
});

test('/debug/ws lists the handshakes that reached the server', async () => {
  const { g, base, ws } = await boot();
  try {
    const sock = new WebSocket(ws);
    await new Promise((res, rej) => { sock.onopen = res; sock.onerror = rej; });
    sock.close();
    const d = await (await fetch(base + '/debug/ws')).json();
    assert.equal(d.handshakes.at(-1).via, 'upgrade');
    assert.equal(d.handshakes.at(-1).upgrade, 'websocket');
    assert.equal(d.handshakes.at(-1).key, true);
    const h = await (await fetch(base + '/health')).json();
    assert.deepEqual(h.transports, ['ws', 'poll']);
  } finally { await g.close(); }
});
