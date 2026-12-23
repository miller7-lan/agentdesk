// One WebSocket carrying many channels (a CLI's terminal, `pc`, the SFTP mount, uploads), shared by both ends.
// A dropped socket does not end the channels: every frame is numbered, kept until the other side confirms it, and
// sent again on the next socket. Only when the session itself is gone do its channels end (exit 255, like ssh).
//
// Frame: type u8, seq u32, channel u32, payload. Types below 16 are numbered; ACK/PING/PONG are not.
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');

const T = { OPEN: 1, DATA: 2, RESIZE: 3, EOF: 4, EXIT: 5, CLOSE: 6, WINDOW: 7, ACK: 16, PING: 17, PONG: 18, BYE: 19 };
const HEADER = 9;
const CHUNK = 16 * 1024;
const WINDOW = 1024 * 1024;          // bytes one channel stream may have on the way without being read
const MAX_PAYLOAD = 256 * 1024;
const MIN_FLIGHT = 48 * 1024;
const MAX_FLIGHT = 1024 * 1024;
const MAX_UNACKED = 64 * 1024 * 1024;
const PING_MS = 15_000;
const DEAD_MS = 45_000;

const frame = (type, seq, channel, payload = Buffer.alloc(0)) => {
  const head = Buffer.allocUnsafe(HEADER);
  head[0] = type; head.writeUInt32BE(seq, 1); head.writeUInt32BE(channel, 5);
  return Buffer.concat([head, payload]);
};
const json = (value) => Buffer.from(JSON.stringify(value));

// stream: 0 stdin, 1 stdout, 2 stderr.
class Channel extends EventEmitter {
  constructor(link, id, spec) {
    super();
    Object.assign(this, { link, id, spec, priority: spec.terminal === true, queue: [], credit: [WINDOW, WINDOW, WINDOW], granted: [0, 0, 0], closed: false });
  }
  // done runs once the data has left the queue: that is the backpressure for whoever produces it.
  send(stream, data, done = () => {}) {
    if (this.closed) { done(); return; }
    if (!data.length) { done(); return; }
    for (let at = 0; at < data.length; at += CHUNK) {
      const part = data.subarray(at, at + CHUNK);
      this.queue.push({ type: T.DATA, stream, payload: Buffer.concat([Buffer.from([stream]), part]), size: part.length, done: at + CHUNK >= data.length ? done : null });
    }
    this.link.pump();
  }
  control(type, value) {
    if (this.closed) return;
    // Sizes may overtake data; the end of a stream and the exit may not.
    if (type === T.RESIZE || type === T.CLOSE) this.link.sequence(type, this.id, value === undefined ? undefined : json(value));
    else { this.queue.push({ type, payload: value === undefined ? undefined : json(value), size: 0 }); this.link.pump(); }
  }
  resize(cols, rows) { this.control(T.RESIZE, { cols, rows }); }
  eof() { this.control(T.EOF); }
  exit(code) { this.control(T.EXIT, { code }); }
  kill() {
    if (this.closed) return;
    this.control(T.CLOSE);
    this.finish(null);
  }
  // The reader has taken `size` bytes of `stream`.
  consumed(stream, size) {
    this.granted[stream] += size;
    if (this.granted[stream] < WINDOW / 4 || this.closed) return;
    this.link.sequence(T.WINDOW, this.id, json({ stream, size: this.granted[stream] }));
    this.granted[stream] = 0;
  }
  finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.link.channels.delete(this.id);
    for (const item of this.queue.splice(0)) item.done?.();
    this.emit('end', code, reason);
  }
}

// events: open(channel) on the accepting side; online(), offline() around each socket.
class Link extends EventEmitter {
  constructor({ initiator = false, maxChannels = 64, now = Date.now } = {}) {
    super();
    Object.assign(this, { initiator, maxChannels, now, channels: new Map(), socket: null, next: 1, sent: 0, received: 0, acked: 0,
      unacked: [], unackedBytes: 0, flight: 256 * 1024, minRtt: Infinity, turn: 0, ended: false, ackTimer: null, owedBytes: 0 });
  }

  open(spec) {
    if (this.ended) throw new Error('link_ended');
    const channel = new Channel(this, this.next++, spec);
    this.channels.set(channel.id, channel);
    this.sequence(T.OPEN, channel.id, json(spec));
    return channel;
  }

  sequence(type, id, payload) {
    if (this.ended) return;
    const seq = ++this.sent;
    const data = frame(type, seq, id, payload);
    this.unacked.push({ seq, data, at: this.socket ? this.now() : 0 });
    this.unackedBytes += data.length;
    if (this.unackedBytes > MAX_UNACKED) { this.end('buffer_full'); return; }
    this.raw(data);
  }
  raw(data) { if (this.socket) try { this.socket.send(data); } catch {} }

  // Terminals first and at once; the rest take turns, and only as much as the line carries without a long queue.
  pump() {
    if (this.pumping || this.ended) return;
    this.pumping = true;
    try {
      for (;;) {
        const ready = [...this.channels.values()].filter((channel) => channel.queue.length &&
          (channel.queue[0].type !== T.DATA || channel.credit[channel.queue[0].stream] >= channel.queue[0].size));
        const urgent = ready.filter((channel) => channel.priority);
        if (!urgent.length && this.unackedBytes >= this.flight) return;
        const from = urgent.length ? urgent : ready;
        if (!from.length) return;
        const channel = from[this.turn++ % from.length];
        const item = channel.queue.shift();
        if (item.type === T.DATA) channel.credit[item.stream] -= item.size;
        this.sequence(item.type, channel.id, item.payload);
        item.done?.();
        if (item.type === T.EXIT) channel.finish(null);
      }
    } finally { this.pumping = false; }
  }

  confirm(seq) {
    if (seq > this.sent) throw new Error('bad_ack');
    let last = null;
    while (this.unacked.length && this.unacked[0].seq <= seq) { last = this.unacked.shift(); this.unackedBytes -= last.data.length; }
    if (last?.at) {
      const rtt = Math.max(1, this.now() - last.at);
      this.minRtt = Math.min(this.minRtt, rtt);
      if (rtt > this.minRtt + 400) this.flight = Math.max(MIN_FLIGHT, this.flight * 0.8);
      else this.flight = Math.min(MAX_FLIGHT, this.flight + CHUNK);
    }
    this.pump();
  }

  // A socket that finished its handshake; peerReceived: the last number the other side has.
  attach(socket, peerReceived) {
    this.detach();
    if (this.ended) return;
    if (peerReceived > this.sent || (this.unacked.length ? peerReceived < this.unacked[0].seq - 1 : peerReceived < this.sent)) { this.end('out_of_step'); return; }
    this.socket = socket;
    this.minRtt = Infinity;
    this.confirm(peerReceived);
    const at = this.now();
    for (const item of this.unacked) { item.at = 0; this.raw(item.data); }
    this.heard = at;
    this.beat = setInterval(() => {
      if (this.now() - this.heard > DEAD_MS) { this.drop(); return; }
      this.raw(frame(T.PING, 0, 0));
    }, PING_MS);
    socket.on('message', this.onMessage = (data, binary) => {
      if (socket !== this.socket) return;
      try { if (!binary) throw new Error('bad_frame'); this.receive(data); } catch { this.drop(); }
    });
    socket.on('close', this.onClose = () => { if (socket === this.socket) this.detach(); });
    this.emit('online');
    this.pump();
  }
  drop() { const socket = this.socket; this.detach(); try { socket?.terminate(); } catch {} }
  detach() {
    if (!this.socket) return;
    clearInterval(this.beat);
    clearTimeout(this.ackTimer); this.ackTimer = null;
    const socket = this.socket;
    this.socket = null;
    socket.off('message', this.onMessage); socket.off('close', this.onClose);
    this.emit('offline');
  }

  receive(data) {
    if (data.length < HEADER) throw new Error('bad_frame');
    this.heard = this.now();
    const type = data[0];
    const seq = data.readUInt32BE(1);
    if (type === T.PING) { this.raw(frame(T.PONG, 0, 0)); return; }
    if (type === T.PONG) return;
    if (type === T.BYE) { this.end('bye'); return; }
    if (type === T.ACK) { this.confirm(seq); return; }
    if (seq <= this.received) { this.owe(0, true); return; }     // sent again after a drop, already handled
    if (seq !== this.received + 1) throw new Error('gap');
    this.received = seq;
    this.owe(data.length);
    this.handle(type, data.readUInt32BE(5), data.subarray(HEADER));
  }
  owe(size, now = false) {
    this.owedBytes += size;
    const send = () => { clearTimeout(this.ackTimer); this.ackTimer = null; this.owedBytes = 0; this.raw(frame(T.ACK, this.received, 0)); };
    if (now || this.owedBytes >= 32 * 1024) send();
    else this.ackTimer ||= setTimeout(send, 40);
  }
  handle(type, id, payload) {
    if (type === T.OPEN) {
      if (this.initiator || this.channels.has(id)) throw new Error('bad_open');
      const channel = new Channel(this, id, JSON.parse(payload.toString()));
      this.channels.set(id, channel);
      if (this.channels.size > this.maxChannels) { channel.exit(255); return; }
      this.emit('open', channel);
      return;
    }
    const channel = this.channels.get(id);
    if (!channel) return;                         // already closed here; what was still on the way is dropped
    if (type === T.DATA) channel.emit('data', payload[0], payload.subarray(1));
    else if (type === T.WINDOW) { const { stream, size } = JSON.parse(payload.toString()); channel.credit[stream] += size; this.pump(); }
    else if (type === T.RESIZE) { const { cols, rows } = JSON.parse(payload.toString()); channel.emit('resize', cols, rows); }
    else if (type === T.EOF) channel.emit('eof');
    else if (type === T.EXIT) channel.finish(JSON.parse(payload.toString()).code);
    else if (type === T.CLOSE) channel.finish(null, 'closed');
    else throw new Error('bad_type');
  }

  end(reason = 'ended') {
    if (this.ended) return;
    this.ended = true;
    const socket = this.socket;
    if (this.initiator) this.raw(frame(T.BYE, 0, 0));   // nothing to wait for on the other side
    this.detach();
    try { socket?.close(); } catch {}
    this.unacked = []; this.unackedBytes = 0;
    for (const channel of [...this.channels.values()]) channel.finish(255, reason);
    this.emit('ended', reason);
  }
}

// ---- device keys: the same ed25519 key as for ssh ----
const PUBLIC_DER = Buffer.from('302a300506032b6570032100', 'hex');
const PRIVATE_DER = Buffer.from('302e020100300506032b657004220420', 'hex');
function reader(buffer) {
  let at = 0;
  return { string() { const size = buffer.readUInt32BE(at); const value = buffer.subarray(at + 4, at + 4 + size); if (value.length !== size) throw new Error('bad_key'); at += 4 + size; return value; },
    u32() { const value = buffer.readUInt32BE(at); at += 4; return value; } };
}
function publicKey(line) {
  const [type, blob] = String(line).trim().split(/\s+/);
  if (type !== 'ssh-ed25519') throw new Error('bad_key');
  const read = reader(Buffer.from(blob, 'base64'));
  if (read.string().toString() !== 'ssh-ed25519') throw new Error('bad_key');
  const raw = read.string();
  if (raw.length !== 32) throw new Error('bad_key');
  return crypto.createPublicKey({ key: Buffer.concat([PUBLIC_DER, raw]), format: 'der', type: 'spki' });
}
// An OpenSSH private key file without a passphrase (what AgentDesk makes).
function privateKey(text) {
  const body = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END/.exec(text);
  if (!body) throw new Error('bad_key');
  const data = Buffer.from(body[1].replace(/\s+/g, ''), 'base64');
  if (data.subarray(0, 15).toString('latin1') !== 'openssh-key-v1\0') throw new Error('bad_key');
  const outer = reader(data.subarray(15));
  if (outer.string().toString() !== 'none') throw new Error('key_has_passphrase');
  outer.string(); outer.string();
  if (outer.u32() !== 1) throw new Error('bad_key');
  outer.string();
  const inner = reader(outer.string());
  if (inner.u32() !== inner.u32() || inner.string().toString() !== 'ssh-ed25519') throw new Error('bad_key');
  inner.string();
  return crypto.createPrivateKey({ key: Buffer.concat([PRIVATE_DER, inner.string().subarray(0, 32)]), format: 'der', type: 'pkcs8' });
}
// What the device signs: bound to this server name, this socket's nonce and this session.
const statement = ({ name, nonce, session, resume, received }) =>
  Buffer.from(['agentdesk-lite-ws-v1', name, nonce, session, resume ? 'resume' : 'new', received].join('\n'));

module.exports = { Link, Channel, T, frame, WINDOW, CHUNK, MAX_PAYLOAD, HEADER, publicKey, privateKey, statement };
