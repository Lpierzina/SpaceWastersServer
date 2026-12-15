// HTTP long-polling transport: the same messages as the WebSocket, for hosts whose edge won't pass WebSockets through.
//
// One endpoint, POST /poll, with a JSON body sent as text/plain (a "simple" request: no CORS preflight).
//   {}                                   open a session            → { sid, in: [...] }
//   { sid, ack, wait }                   receive (long poll)       → { in: [{ n, m }, ...] }
//   { sid, out: [{ n, m }, ...] }        send                      → {}
//   { sid, bye: true }                   leave                     → {}
// Any reply may carry `closed: { code, reason }`: the session is over.
//
// Delivery survives a lost response both ways: the server keeps what it sent until the client acks it (`ack` = the
// highest `n` received), and ignores client messages whose `n` it has already seen, so a send can be retried.
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';

const MAX_WAIT_MS = 15000;      // the longest a receive is held open
const GONE_MS = 15000;          // a session that hasn't polled for this long is closed
const CLOSED_KEEP_MS = 10000;   // a closed session answers "closed" for this long, so the client hears why
const MAX_BODY = 256 * 1024;
const MAX_QUEUE = 2000;         // a client that stops acking is dropped before its queue grows without bound

/** One polling client, with the same interface the lobby uses for a WebSocket connection. */
export class PollConnection extends EventEmitter {
  constructor({ ip = '', maxMessage = 64 * 1024, now = () => Date.now() } = {}) {
    super();
    this.sid = randomBytes(16).toString('base64url');
    this.ip = ip;
    this.maxMessage = maxMessage;
    this.now = now;
    this.open = true;
    this.lastSeen = now();
    this.queue = [];      // [{ n, m }] sent, not yet acked
    this.n = 0;           // last n sent
    this.inN = 0;         // last client n handled
    this.held = null;     // { respond, timer } a receive waiting for messages
    this.closedWith = null;
    this.flushQueued = false;
  }

  send(text) {
    if (!this.open) return;
    this.queue.push({ n: ++this.n, m: text });
    if (this.queue.length > MAX_QUEUE) { this.close(1008, 'too far behind'); return; }
    // answer a waiting receive once this tick's messages are all queued
    if (this.held && !this.flushQueued) { this.flushQueued = true; setImmediate(() => { this.flushQueued = false; this.release(); }); }
  }

  sendJson(obj) { this.send(JSON.stringify(obj)); }

  /** WebSocket keep-alive has no meaning here: polling is the keep-alive */
  ping() {}

  close(code = 1000, reason = '') {
    if (!this.open) return;
    this.open = false;
    this.closedWith = { code, reason: String(reason).slice(0, 120) };
    this.release();
    this.emit('close', code, reason);
  }

  /** client messages: each `n` is handled once */
  receive(out) {
    if (!Array.isArray(out)) return;
    for (const item of out) {
      if (!this.open) return;
      const n = Number(item?.n), m = item?.m;
      if (!Number.isInteger(n) || n <= this.inN || typeof m !== 'string') continue;
      this.inN = n;
      if (Buffer.byteLength(m, 'utf8') > this.maxMessage) { this.close(1009, 'message too big'); return; }
      this.emit('message', m);
    }
  }

  ack(n) {
    n = Number(n);
    if (!Number.isFinite(n)) return;
    let i = 0;
    while (i < this.queue.length && this.queue[i].n <= n) i++;
    if (i) this.queue.splice(0, i);
  }

  /** a receive: answer now if there's anything to say, else hold it until there is (or `wait` runs out) */
  poll(wait, respond) {
    this.lastSeen = this.now();
    this.release(); // one receive at a time: an older one answers with what it has
    if (this.queue.length || !this.open || !(wait > 0)) { respond(this.reply()); return; }
    const timer = setTimeout(() => this.release(), Math.min(wait, MAX_WAIT_MS));
    this.held = { respond, timer };
  }

  release() {
    if (!this.held) return;
    const { respond, timer } = this.held;
    this.held = null;
    clearTimeout(timer);
    this.lastSeen = this.now();
    respond(this.reply());
  }

  reply() {
    const r = { in: this.queue.slice() };
    if (this.closedWith) r.closed = this.closedWith;
    return r;
  }
}

/**
 * The /poll endpoint. `onConnection(conn, req)` gets each new session, as with WebSockets; `accept(req)` may refuse
 * one. Returns { handle(req, res, headers), sessions, close() }.
 */
export function createPolling({ onConnection, accept = () => true, maxMessage, now = () => Date.now() } = {}) {
  const sessions = new Map();

  const reap = setInterval(() => {
    const t = now();
    for (const [sid, c] of sessions) {
      if (c.open && !c.held && t - c.lastSeen > GONE_MS) c.close(1001, 'gone');
      if (!c.open && t - c.lastSeen > CLOSED_KEEP_MS) sessions.delete(sid);
    }
  }, 2000);
  reap.unref?.();

  function handle(req, res, headers = {}) {
    const send = (status, body) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { ...headers, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST') return send(405, { error: 'POST only' });
    let size = 0;
    const chunks = [];
    req.on('data', d => {
      size += d.length;
      if (size > MAX_BODY) { send(413, { error: 'too big' }); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return send(400, { error: 'bad json' }); }
      if (!body || typeof body !== 'object') return send(400, { error: 'bad json' });

      if (!body.sid) {
        if (!accept(req)) return send(403, { error: 'origin not allowed' });
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        const conn = new PollConnection({ ip, maxMessage, now });
        sessions.set(conn.sid, conn);
        onConnection(conn, req);
        return send(200, { sid: conn.sid, ...conn.reply() });
      }

      const conn = sessions.get(String(body.sid));
      if (!conn) return send(200, { in: [], closed: { code: 4404, reason: 'session expired' } });
      conn.lastSeen = now();
      if (body.bye) { conn.close(1000, 'bye'); sessions.delete(conn.sid); return send(200, {}); }
      if (body.out) conn.receive(body.out);
      if (body.ack === undefined) return send(200, conn.closedWith ? { closed: conn.closedWith } : {});
      conn.ack(body.ack);
      // a client that gave up on a held receive shouldn't take the next answer with it
      let done = false;
      res.on('close', () => { if (!done && conn.held?.respond === respond) { clearTimeout(conn.held.timer); conn.held = null; } });
      const respond = r => { done = true; send(200, r); };
      conn.poll(Number(body.wait) || 0, respond);
    });
  }

  const close = () => {
    clearInterval(reap);
    for (const c of sessions.values()) c.close(1001, 'server restarting');
    sessions.clear();
  };

  return { handle, sessions, close };
}
