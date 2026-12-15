import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { acceptKey, encodeFrame, attachWebSocket, fixUpgradeHead } from '../src/ws.mjs';

test('the accept key matches the RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('frame lengths: short, 16-bit and 64-bit', () => {
  assert.deepEqual([...encodeFrame(1, Buffer.from('hi'))], [0x81, 2, 104, 105]);
  const mid = encodeFrame(1, Buffer.alloc(300));
  assert.equal(mid[1], 126); assert.equal(mid.readUInt16BE(2), 300);
  const big = encodeFrame(2, Buffer.alloc(70000));
  assert.equal(big[1], 127); assert.equal(Number(big.readBigUInt64BE(2)), 70000);
});

/** an echo server on a random port */
async function echo(opts = {}) {
  const server = createServer((_, res) => res.end('plain'));
  const conns = [];
  attachWebSocket(server, { maxMessage: 1024, ...opts, onConnection: c => { conns.push(c); c.on('message', m => c.send('echo:' + m)); } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}/`;
  return { server, url, conns, port: server.address().port, // upgraded sockets don't always let server.close() call back, so don't wait for it
  stop: async () => { server.close(); server.closeAllConnections(); } };
}

const opened = ws => new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const nextMessage = ws => new Promise(res => { ws.onmessage = e => res(e.data); });
const closed = ws => new Promise(res => { ws.onclose = e => res(e); });

test('a real WebSocket client: echo, unicode, long and fragmented-size messages, clean close', async () => {
  const s = await echo();
  const ws = new WebSocket(s.url);
  await opened(ws);
  ws.send('hello');
  assert.equal(await nextMessage(ws), 'echo:hello');
  ws.send('ñandú 🚀');
  assert.equal(await nextMessage(ws), 'echo:ñandú 🚀');
  const long = 'x'.repeat(1000);
  ws.send(long);
  assert.equal(await nextMessage(ws), 'echo:' + long);
  const c = closed(ws);
  ws.close(1000, 'bye');
  assert.equal((await c).code, 1000);
  await s.stop();
});

test('an oversized message closes the connection with 1009', async () => {
  const s = await echo();
  const ws = new WebSocket(s.url);
  await opened(ws);
  const c = closed(ws);
  ws.send('y'.repeat(5000));
  assert.equal((await c).code, 1009);
  await s.stop();
});

test('binary messages are refused with 1003', async () => {
  const s = await echo();
  const ws = new WebSocket(s.url);
  await opened(ws);
  const c = closed(ws);
  ws.send(new Uint8Array([1, 2, 3]));
  assert.equal((await c).code, 1003);
  await s.stop();
});

test('refused origins and non-websocket upgrades get HTTP errors', async () => {
  const s = await echo({ accept: req => req.headers.origin !== 'https://evil.example' });
  const raw = (headers) => new Promise(res => {
    const sock = connect(s.port, '127.0.0.1', () => sock.write(`GET / HTTP/1.1\r\nHost: x\r\n${headers}\r\n`));
    let data = ''; sock.on('data', d => { data += d; }); sock.on('close', () => res(data)); sock.on('error', () => res(data));
  });
  const key = randomBytes(16).toString('base64');
  const good = `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n`;
  assert.match(await raw(good + 'Origin: https://evil.example\r\n'), /^HTTP\/1.1 403/);
  assert.match(await raw('Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 8\r\n'), /^HTTP\/1.1 400/);
  await s.stop();
});

test('fragmented frames from a raw client are reassembled; unmasked frames are refused', async () => {
  const s = await echo();
  const key = randomBytes(16).toString('base64');
  const masked = (op, fin, text) => {
    const p = Buffer.from(text), mask = randomBytes(4), out = Buffer.from(p);
    for (let i = 0; i < out.length; i++) out[i] ^= mask[i & 3];
    return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, 0x80 | p.length]), mask, out]);
  };
  const reply = await new Promise(res => {
    const sock = connect(s.port, '127.0.0.1', () => sock.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`));
    let buf = Buffer.alloc(0), upgraded = false;
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        assert.match(buf.subarray(0, end).toString(), new RegExp(acceptKey(key).replace(/[+/]/g, '\\$&')));
        buf = buf.subarray(end + 4); upgraded = true;
        // "ab" + "cd" in two frames, with a ping between them
        sock.write(Buffer.concat([masked(1, false, 'ab'), masked(9, true, 'p'), masked(0, true, 'cd')]));
      }
      // skip the pong (0x8a), then read the text frame
      while (buf.length >= 2) {
        const len = buf[1] & 0x7f;
        if (buf.length < 2 + len) return;
        const frame = buf.subarray(0, 2 + len); buf = buf.subarray(2 + len);
        if (frame[0] === 0x81) { sock.destroy(); res(frame.subarray(2).toString()); }
      }
    });
  });
  assert.equal(reply, 'echo:abcd');

  const code = await new Promise(res => {
    const sock = connect(s.port, '127.0.0.1', () => sock.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`));
    let buf = Buffer.alloc(0), sent = false;
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (!sent && end >= 0) { sent = true; buf = buf.subarray(end + 4); sock.write(Buffer.from([0x81, 2, 104, 105])); }
      if (sent && buf.length >= 4 && buf[0] === 0x88) res(buf.readUInt16BE(2));
    });
  });
  assert.equal(code, 1002);
  await s.stop();
});

test('fixUpgradeHead adds Connection: Upgrade only to a websocket handshake that lacks it', () => {
  const ws = 'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nSec-WebSocket-Key: k';
  assert.equal(fixUpgradeHead(ws), 'GET / HTTP/1.1\r\nConnection: Upgrade\r\nHost: x\r\nUpgrade: websocket\r\nSec-WebSocket-Key: k');
  // a Connection header without the upgrade token is replaced
  assert.equal(fixUpgradeHead(ws + '\r\nConnection: keep-alive'), 'GET / HTTP/1.1\r\nConnection: Upgrade\r\nHost: x\r\nUpgrade: websocket\r\nSec-WebSocket-Key: k');
  const good = ws + '\r\nConnection: keep-alive, Upgrade';
  assert.equal(fixUpgradeHead(good), good);
  const plain = 'GET /health HTTP/1.1\r\nHost: x\r\nConnection: keep-alive';
  assert.equal(fixUpgradeHead(plain), plain);
});

/** send raw bytes (in pieces, to exercise buffering) and collect the reply until `until` matches */
function rawExchange(port, pieces, until) {
  return new Promise((res, rej) => {
    const sock = connect(port, '127.0.0.1', async () => {
      for (const p of pieces) { sock.write(p); await new Promise(r => setTimeout(r, 15)); }
    });
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => { sock.destroy(); rej(new Error('no reply: ' + buf.toString())); }, 3000);
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      const out = until(buf, sock);
      if (out !== undefined) { clearTimeout(t); sock.destroy(); res(out); }
    });
    sock.on('error', rej);
  });
}

test('a handshake replayed by a proxy that dropped the Connection header still upgrades', async () => {
  const s = await echo();
  const key = randomBytes(16).toString('base64');
  // what Shadw's edge sends to the app: no Connection header, its own headers added
  const head = `GET / HTTP/1.1\r\nhost: spacewastersserver.shadw.app\r\nx-hive-proxied: 1\r\nx-hive-request-id: abc\r\n`
    + `upgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${key}\r\norigin: https://spacewastelandracer.shadw.app\r\n\r\n`;
  const p = Buffer.from('hey'), mask = randomBytes(4), body = Buffer.from(p);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  let sent = false;
  const reply = await rawExchange(s.port, [head.slice(0, 40), head.slice(40)], (buf, sock) => {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const status = buf.subarray(0, end).toString();
    assert.match(status, /^HTTP\/1\.1 101 /);
    assert.ok(status.includes(acceptKey(key)));
    if (!sent) { sent = true; sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | p.length]), mask, body])); }
    const rest = buf.subarray(end + 4);
    if (rest.length >= 2 && rest.length >= 2 + rest[1]) return rest.subarray(2, 2 + rest[1]).toString();
  }).finally(() => s.stop());
  assert.equal(reply, 'echo:hey');
});

test('plain HTTP requests are untouched, including keep-alive', async () => {
  const s = await echo();
  const two = 'GET /a HTTP/1.1\r\nHost: x\r\n\r\nGET /b HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
  const text = await rawExchange(s.port, [two.slice(0, 10), two.slice(10)], buf => {
    const t = buf.toString();
    if ((t.match(/plain/g) || []).length === 2) return t;
  }).catch(e => { s.stop(); throw e; });
  assert.equal((text.match(/HTTP\/1\.1 200 OK/g) || []).length, 2);
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/`);
    assert.equal(await res.text(), 'plain');
  } finally { await s.stop(); }
});
