// A small, dependency-free WebSocket server (RFC 6455): the handshake, framing, ping/pong and close.
// Text messages only (the game speaks JSON). Shadw installs nothing, so this replaces the `ws` package.
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { cont: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };

export const acceptKey = key => createHash('sha1').update(key + GUID).digest('base64');

/** encode one frame, server to client (never masked) */
export function encodeFrame(opcode, payload = Buffer.alloc(0), fin = true) {
  const len = payload.length;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = (fin ? 0x80 : 0) | opcode;
  if (len < 126) head[1] = len;
  else if (len < 65536) { head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

/**
 * One WebSocket connection. Events: 'message' (string), 'close' (code, reason).
 * `maxMessage`: larger messages close the connection with 1009.
 */
export class WsConnection extends EventEmitter {
  constructor(socket, { maxMessage = 64 * 1024, ip = '' } = {}) {
    super();
    this.id = randomUUID();
    this.socket = socket;
    this.ip = ip;
    this.maxMessage = maxMessage;
    this.open = true;
    this.lastSeen = Date.now();
    this.buf = Buffer.alloc(0);
    this.frag = null; // { opcode, parts: Buffer[], size }
    socket.setNoDelay(true);
    socket.on('data', d => this.onData(d));
    socket.on('close', () => this.finish(1006, 'connection lost'));
    socket.on('error', () => this.finish(1006, 'connection error'));
  }

  send(text) {
    if (!this.open) return;
    this.socket.write(encodeFrame(OP.text, Buffer.from(text, 'utf8')));
  }

  sendJson(obj) { this.send(JSON.stringify(obj)); }

  ping() { if (this.open) this.socket.write(encodeFrame(OP.ping)); }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    const r = Buffer.from(String(reason).slice(0, 120), 'utf8'), p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0); r.copy(p, 2);
    this.socket.write(encodeFrame(OP.close, p));
    this.socket.end();
    this.finish(code, reason);
  }

  finish(code, reason) {
    if (!this.open) return;
    this.open = false;
    this.socket.destroy();
    this.emit('close', code, reason);
  }

  onData(d) {
    this.lastSeen = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.open) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, rsv = b[0] & 0x70, opcode = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessage)) return this.close(1009, 'message too big');
        len = Number(big); off = 10;
      }
      if (rsv) return this.close(1002, 'unexpected extension bits');
      if (!masked) return this.close(1002, 'client frames must be masked');
      if (len > this.maxMessage) return this.close(1009, 'message too big');
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4), payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      this.onFrame(fin, opcode, payload);
    }
  }

  onFrame(fin, opcode, payload) {
    if (opcode >= 0x8) { // control frames: never fragmented, at most 125 bytes
      if (!fin || payload.length > 125) return this.close(1002, 'bad control frame');
      if (opcode === OP.ping) this.socket.write(encodeFrame(OP.pong, payload));
      else if (opcode === OP.close) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        this.close(code === 1005 || code === 1006 ? 1000 : code);
      } else if (opcode !== OP.pong) this.close(1002, 'unknown opcode');
      return;
    }
    if (opcode === OP.cont) {
      if (!this.frag) return this.close(1002, 'continuation without a start');
      this.frag.parts.push(payload); this.frag.size += payload.length;
      if (this.frag.size > this.maxMessage) return this.close(1009, 'message too big');
      if (!fin) return;
      const { opcode: op, parts } = this.frag; this.frag = null;
      return this.deliver(op, Buffer.concat(parts));
    }
    if (this.frag) return this.close(1002, 'new message inside a fragmented one');
    if (opcode !== OP.text && opcode !== OP.binary) return this.close(1002, 'unknown opcode');
    if (!fin) { this.frag = { opcode, parts: [payload], size: payload.length }; return; }
    this.deliver(opcode, payload);
  }

  deliver(opcode, payload) {
    if (opcode !== OP.text) return this.close(1003, 'text messages only');
    const text = payload.toString('utf8');
    if (Buffer.byteLength(text, 'utf8') !== payload.length || text.includes('�')) return this.close(1007, 'invalid utf-8');
    this.emit('message', text);
  }
}

/**
 * Accept WebSocket upgrades on an http.Server. `onConnection(conn, req)` gets each accepted connection.
 * `accept(req)` may return false to refuse one (403).
 */
export function attachWebSocket(server, { onConnection, accept = () => true, maxMessage } = {}) {
  repairUpgradeHeaders(server);
  server.on('upgrade', (req, socket) => {
    // Node takes its own listeners off a socket it hands over here, and an 'error' nobody listens for ends the process: until
    // 1.4.1 one refused handshake whose sender hung up (ECONNRESET) took the whole server down
    socket.on('error', () => {});
    const key = req.headers['sec-websocket-key'];
    const ok = String(req.headers.upgrade || '').toLowerCase() === 'websocket' && typeof key === 'string' && key.length >= 16
      && req.headers['sec-websocket-version'] === '13';
    if (!ok) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return; }
    if (!accept(req)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      '', '',
    ].join('\r\n'));
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    onConnection(new WsConnection(socket, { maxMessage, ip }), req);
  });
}

const HEAD_LIMIT = 16384;

/**
 * Add `Connection: Upgrade` to a WebSocket handshake that arrives without it.
 *
 * Node only treats a request as an upgrade when it carries both `Upgrade: websocket` and
 * `Connection: Upgrade`. Some proxies drop `Connection` (a hop-by-hop header) when they replay
 * the handshake to the app: Shadw's edge does. Node then answers it as a plain GET, and the
 * browser's WebSocket fails. So the first request head on each connection is read here, fixed if
 * needed, and handed to Node's HTTP parser as if it had arrived that way.
 */
export function fixUpgradeHead(head) {
  const lines = head.split('\r\n');
  const has = re => lines.some((l, i) => i > 0 && re.test(l));
  if (!has(/^upgrade:\s*websocket\s*$/i) || has(/^connection:.*\bupgrade\b/i)) return head;
  const kept = lines.filter((l, i) => i === 0 || !/^connection:/i.test(l));
  return [kept[0], 'Connection: Upgrade', ...kept.slice(1)].join('\r\n');
}

function repairUpgradeHeaders(server) {
  if (server.__upgradeRepair) return;
  server.__upgradeRepair = true;
  const emit = server.emit;
  server.emit = function (event, socket, ...rest) {
    if (event !== 'connection') return emit.call(this, event, socket, ...rest);
    socket.on('error', () => {}); // (a connection cut at any point is no reason to stop, see 'upgrade' above)
    let buf = Buffer.alloc(0), done = false;
    const handOff = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('end', handOff);
      socket.removeListener('error', handOff);
      socket.pause();
      const end = buf.indexOf('\r\n\r\n');
      if (end >= 0) {
        const head = buf.subarray(0, end).toString('latin1');
        const fixed = fixUpgradeHead(head);
        if (fixed !== head) buf = Buffer.concat([Buffer.from(fixed, 'latin1'), buf.subarray(end)]);
      }
      if (buf.length) socket.unshift(buf);
      emit.call(this, 'connection', socket, ...rest);
      socket.resume();
    };
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.indexOf('\r\n\r\n') >= 0 || buf.length >= HEAD_LIMIT) handOff();
    };
    // a client that never finishes its head is left to Node's own timeouts
    const timer = setTimeout(handOff, 10000);
    timer.unref?.();
    socket.on('data', onData);
    socket.once('end', handOff);
    socket.once('error', handOff);
    return true;
  };
}
