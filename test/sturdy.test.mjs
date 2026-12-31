// One bad connection, message or launch must not take the server down: every room lives in the one process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, symlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGameServer, SERVER_VERSION } from '../src/app.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

/** run the server as a host would (`args` after `node`) and call `use(port, child)` once it answers */
async function launched(args, cwd, use) {
  const port = await freePort();
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  try {
    let health = null;
    for (let i = 0; i < 100 && !health && child.exitCode === null; i++) {
      health = await fetch(`http://127.0.0.1:${port}/health`).then(r => r.json(), () => null);
      if (!health) await wait(50);
    }
    assert.ok(health?.ok, `the server never answered (exit code ${child.exitCode}): ${out}`);
    assert.equal(health.version, SERVER_VERSION);
    await use(port, child);
  } finally { child.kill('SIGKILL'); }
}

/** open a raw connection, say `text`, and cut it off with a reset */
const cutOff = (port, text) => new Promise(done => {
  const s = net.connect(port, '127.0.0.1', () => { s.write(text); setTimeout(() => { s.resetAndDestroy(); done(); }, 20); });
  s.on('error', () => {});
});
const upgrade = (...lines) => ['GET / HTTP/1.1', 'Host: x', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', ...lines, '', ''].join('\r\n');

test('it starts however a host runs it: directly, through a linked folder, or from a launcher', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spacewasters-'));
  try {
    await symlink(ROOT, join(dir, 'app'), 'dir');
    await writeFile(join(dir, 'launch.mjs'), `await import(${JSON.stringify(pathToFileURL(join(ROOT, 'server.mjs')).href)});\n`);
    await Promise.all([
      launched(['server.mjs'], ROOT, async () => {}),
      launched([join(dir, 'app', 'server.mjs')], dir, async () => {}),
      launched([join(dir, 'launch.mjs')], dir, async () => {}),
    ]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('connections cut off at any point leave the server running', async () => {
  await launched(['server.mjs'], ROOT, async (port, child) => {
    const heads = [
      upgrade(),                                                    // refused: no key
      upgrade('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='),       // accepted, then cut
      upgrade().slice(0, 40),                                       // half a head
      'GET / HTTP/1.1\r\nHost: x\r\n\r\n', '\x16\x03\x01\x02\x00', '',
    ];
    for (let i = 0; i < 5; i++) await Promise.all(heads.map(h => cutOff(port, h)));
    await wait(100);
    assert.equal(child.exitCode, null);
    const h = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.errors, 0, 'handled where they happen, not by the safety net');
  });
});

test('a message the rooms trip over costs its sender the connection and is noted; others play on', async () => {
  const g = createGameServer({ log: () => {} });
  await new Promise(r => g.server.listen(0, '127.0.0.1', r));
  const base = `127.0.0.1:${g.server.address().port}`;
  const receive = g.lobby.receive;
  g.lobby.receive = function (p, text) { if (text === 'boom') throw new Error('boom went the room'); return receive.call(this, p, text); };
  const open = () => new Promise((res, rej) => { const ws = new WebSocket(`ws://${base}/`); ws.onopen = () => res(ws); ws.onerror = rej; });
  const [bad, good] = await Promise.all([open(), open()]);
  const closed = new Promise(r => { bad.onclose = e => r(e.code); });
  bad.send('boom');
  assert.equal(await closed, 1011);
  const pong = new Promise(r => { good.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'pong') r(m); }; });
  good.send(JSON.stringify({ t: 'ping', c: 5 }));
  assert.equal((await pong).c, 5);
  assert.equal((await (await fetch(`http://${base}/health`)).json()).errors, 1);
  const seen = await (await fetch(`http://${base}/debug/errors`)).json();
  assert.equal(seen.count, 1);
  assert.match(seen.errors[0].error, /boom went the room/);
  good.close();
  await g.close();
});

test('a port it cannot have is said, and ends it', async () => {
  const taken = net.createServer();
  await new Promise(r => taken.listen(0, '0.0.0.0', r));
  const child = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env: { ...process.env, PORT: String(taken.address().port) }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const code = await new Promise(r => child.on('close', r));
  taken.close();
  assert.equal(code, 1);
  assert.match(err, /can't listen on/);
});
