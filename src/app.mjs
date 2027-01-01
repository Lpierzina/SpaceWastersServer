// The SpaceWasters multiplayer server, built but not started (../server.mjs starts it): rooms, lobbies and race relay over
// WebSockets and long-polling, the status page, and what keeps one bad connection from ending everyone's race.
import { createServer } from 'node:http';
import { attachWebSocket } from './ws.mjs';
import { createPolling } from './poll.mjs';
import { Lobby } from './rooms.mjs';
import { LIMITS, PROTOCOL_VERSION } from './protocol.mjs';

export const SERVER_VERSION = '1.5.0';

/**
 * Build the server (not yet listening). `origins`: allowed browser origins for WebSocket connections
 * (empty = any). `ice`: for voice chat, see protocol.mjs. Returns { server, lobby, failed, close, … }; `failed(where, error)` notes something that went wrong.
 */
export function createGameServer({ origins = [], limits = {}, ice, log = console.log } = {}) {
  const lobby = new Lobby({ limits, ice });
  const started = Date.now();
  // what went wrong while serving, the last few: hosts don't always keep a log (`/debug/errors`; the count is in /health)
  const errors = { count: 0, last: [] };
  const failed = (where, e) => {
    errors.count++;
    errors.last.push({ at: new Date().toISOString(), where, error: String(e?.stack || e).slice(0, 600) });
    if (errors.last.length > 20) errors.last.shift();
    log(`error in ${where}: ${e?.stack || e}`);
  };
  const accept = req => !origins.length || !req.headers.origin || origins.includes(req.headers.origin);
  const onConnection = conn => {
    const p = lobby.connect(conn);
    if (!p) return;
    // a message the rooms trip over costs its sender the connection, not everyone theirs
    conn.on('message', text => { try { lobby.receive(p, text); } catch (e) { failed('a message', e); conn.close(1011, 'server error'); } });
    conn.on('close', () => { try { lobby.disconnect(p); } catch (e) { failed('a goodbye', e); } });
  };
  const polling = createPolling({ onConnection, accept, maxMessage: LIMITS.messageBytes });

  // what WebSocket handshakes looked like when they reached this process (header names and the
  // upgrade-related values only): for working out what a host's proxy does to them
  const handshakes = [];
  const noteHandshake = (via, req) => {
    const h = req.headers;
    const entry = {
      at: new Date().toISOString(), via, method: req.method, url: req.url,
      upgrade: h.upgrade ?? null, connection: h.connection ?? null,
      version: h['sec-websocket-version'] ?? null, key: !!h['sec-websocket-key'],
      names: Object.keys(h).filter(k => k !== 'cookie' && k !== 'authorization'),
    };
    handshakes.push(entry);
    if (handshakes.length > 20) handshakes.shift();
    log(`handshake via ${via}: upgrade=${entry.upgrade} connection=${entry.connection} key=${entry.key}`);
  };

  const server = createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...headers, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' });
      return res.end();
    }
    if (req.headers['sec-websocket-key'] || req.headers.upgrade) noteHandshake('request', req);
    if (path === '/poll' || path === '/api/poll') return polling.handle(req, res, headers);
    if (path === '/debug/ws') {
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ handshakes }, null, 1));
    }
    if (path === '/debug/errors') {
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ count: errors.count, errors: errors.last }, null, 1));
    }
    if (path === '/health' || path === '/api/health') {
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, version: SERVER_VERSION, protocol: PROTOCOL_VERSION, transports: ['ws', 'poll'], uptime: Math.round((Date.now() - started) / 1000), errors: errors.count, ...lobby.stats() }));
    }
    if (path === '/') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(`SpaceWasters multiplayer server ${SERVER_VERSION} (protocol ${PROTOCOL_VERSION}).\nConnect with a WebSocket to this address, or long-poll POST /poll. Status: /health\n`);
    }
    res.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
  });

  server.on('upgrade', req => noteHandshake('upgrade', req));
  attachWebSocket(server, { maxMessage: LIMITS.messageBytes, accept, onConnection });

  const tick = setInterval(() => { try { lobby.tick(); } catch (e) { failed('the clock', e); } }, 1000 / LIMITS.tickHz);
  // keep idle connections honest: ping everyone, drop anyone silent for too long
  const beat = setInterval(() => {
    const t = Date.now();
    for (const p of lobby.players.values()) {
      if (t - p.conn.lastSeen > LIMITS.idleMs) p.conn.close(1001, 'idle');
      else p.conn.ping?.();
    }
  }, 20000);
  const status = setInterval(() => { const s = lobby.stats(); if (s.players) log(`players ${s.players}, rooms ${s.rooms}, racing ${s.racing}`); }, 60000);
  tick.unref(); beat.unref(); status.unref();

  const close = () => new Promise(resolve => {
    clearInterval(tick); clearInterval(beat); clearInterval(status);
    polling.close();
    for (const p of [...lobby.players.values()]) p.conn.close(1001, 'server restarting');
    // upgraded sockets don't always let server.close() call back, so don't wait on it for long
    const done = setTimeout(resolve, 300);
    server.close(() => { clearTimeout(done); resolve(); });
    server.closeAllConnections?.();
  });

  return { server, lobby, polling, handshakes, errors, failed, close };
}
