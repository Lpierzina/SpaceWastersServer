// SpaceWasters multiplayer server: rooms, lobbies and race relay over WebSockets.
// No dependencies: run it with `node server.mjs`. Listens on $PORT (Shadw sets it), default 8080.
import { createServer } from 'node:http';
import { attachWebSocket } from './src/ws.mjs';
import { createPolling } from './src/poll.mjs';
import { Lobby } from './src/rooms.mjs';
import { LIMITS, PROTOCOL_VERSION } from './src/protocol.mjs';

export const SERVER_VERSION = '1.2.0';

/**
 * Build the server (not yet listening). `origins`: allowed browser origins for WebSocket connections
 * (empty = any). Returns { server, lobby, close }.
 */
export function createGameServer({ origins = [], limits = {}, log = console.log } = {}) {
  const lobby = new Lobby({ limits });
  const started = Date.now();
  const accept = req => !origins.length || !req.headers.origin || origins.includes(req.headers.origin);
  const onConnection = conn => {
    const p = lobby.connect(conn);
    if (!p) return;
    conn.on('message', text => lobby.receive(p, text));
    conn.on('close', () => lobby.disconnect(p));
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
    if (path === '/health' || path === '/api/health') {
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, version: SERVER_VERSION, protocol: PROTOCOL_VERSION, transports: ['ws', 'poll'], uptime: Math.round((Date.now() - started) / 1000), ...lobby.stats() }));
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

  const tick = setInterval(() => lobby.tick(), 1000 / LIMITS.tickHz);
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

  return { server, lobby, polling, handshakes, close };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT) || 8080;
  const origins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const { server, close } = createGameServer({ origins });
  server.listen(port, '0.0.0.0', () => console.log(`SpaceWasters server ${SERVER_VERSION} on :${port}${origins.length ? ` (origins: ${origins.join(', ')})` : ''}`));
  const stop = () => { console.log('shutting down'); close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
