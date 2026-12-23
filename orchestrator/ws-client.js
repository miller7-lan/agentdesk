// The computer's side of ws-link.js: one outgoing wss connection for everything, made only while something needs it.
// It connects straight to the server (never through a system proxy), first directly, then through the backup.
// channel() looks like a child process, terminal() like node-pty, so native-cli-ssh.js can use either transport.
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const fs = require('node:fs');
const tls = require('node:tls');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { Link, MAX_PAYLOAD, privateKey, statement } = require('./ws-link');

const RETRY = [0, 1000, 2000, 5000, 10_000, 20_000, 30_000];
const IDLE_MS = 60_000;
const HOST = /^[A-Za-z0-9.:-]{1,253}$/;

function checkConfig(ws) {
  const routes = [{ name: 'direct', host: ws?.host || ws?.name, port: ws?.port || 443 }, ...(ws?.backup ? [{ name: 'backup', ...ws.backup }] : [])];
  if (!HOST.test(ws?.name || '') || routes.some(({ host, port }) => !HOST.test(host || '') || !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('WebSocket 连接配置不正确。');
  }
  return routes;
}

// config: { name: certificate name, port, host?: address to dial, backup?: { host, port } }
function createWsClient({ config, keyFile, onState = () => {}, connectTimeout = 15_000, firstTry = 5000, idle = IDLE_MS, ca, dial = tls.connect, retry = RETRY }) {
  const routes = checkConfig(config);
  let link = null;
  let session = null;
  let established = false;
  let socket = null;
  let timer = null;
  let idleTimer = null;
  let attempt = 0;
  let turn = 0;
  let since = 0;
  let state = { online: false, route: null };
  const setState = (next) => { state = next; onState(state); };

  function ensure() {
    clearTimeout(idleTimer);
    if (link && !link.ended) return link;
    const mine = new Link({ initiator: true });
    link = mine; session = crypto.randomBytes(16).toString('hex'); established = false; attempt = 0; turn = 0;
    // A drop: back at once, directly first.
    mine.on('offline', () => { if (link !== mine || mine.ended) return; socket = null; turn = 0;
      attempt = Date.now() - since < 10_000 ? 2 : 0; setState({ online: false, route: null }); schedule(); });
    mine.on('ended', () => { if (link === mine) shut(); });
    schedule();
    return mine;
  }
  function shut() {
    clearTimeout(timer); clearTimeout(idleTimer); timer = null;
    link = null;
    const old = socket; socket = null;
    // An open socket is closed by the link, after its goodbye.
    try { if (old?.readyState !== WebSocket.CLOSING) old?.terminate(); } catch {}
    setState({ online: false, route: null });
  }
  function schedule() {
    if (timer || socket || !link) return;
    timer = setTimeout(() => { timer = null; connect(); }, retry[Math.min(attempt++, retry.length - 1)]);
  }
  function connect() {
    const mine = link;
    if (!mine) return;
    const route = routes[turn++ % routes.length];
    let key;
    try { key = privateKey(fs.readFileSync(keyFile, 'utf8')); } catch { refuse(mine); return; }
    const ws = new WebSocket(`wss://${config.name}:${config.port || 443}/link`, { perMessageDeflate: false, maxPayload: MAX_PAYLOAD, followRedirects: false,
      createConnection: () => dial({ host: route.host, port: route.port, servername: config.name, ALPNProtocols: ['http/1.1'], rejectUnauthorized: true, ...(ca && { ca }) }) });
    socket = ws;
    // A blocked way often just stays silent: with a backup, the first try is given up early.
    const limit = setTimeout(() => ws.terminate(), routes.length > 1 && turn === 1 ? Math.min(firstTry, connectTimeout) : connectTimeout);
    const failed = () => { clearTimeout(limit); if (socket !== ws) return; socket = null; schedule(); };
    ws.on('error', () => {});
    ws.on('close', failed);
    const early = (data, binary) => {
      let message;
      try { if (binary) throw new Error(); message = JSON.parse(data.toString()); } catch { ws.terminate(); return; }
      if (message.t === 'challenge') {
        const said = { session, resume: established, received: mine.received };
        const signature = crypto.sign(null, statement({ name: config.name, nonce: String(message.nonce), ...said }), key).toString('base64');
        const der = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' });
        ws.send(JSON.stringify({ t: 'hello', ...said, key: der.subarray(-32).toString('base64'), signature }));
      } else if (message.t === 'refused') { clearTimeout(limit); refuse(mine); } else if (message.t === 'gone') {
        // The server no longer has this session: its channels end, whoever used them opens new ones.
        clearTimeout(limit); mine.end('session_lost');
      } else if (message.t === 'welcome') {
        clearTimeout(limit);
        ws.off('message', early); ws.off('close', failed);
        established = true; attempt = 0; since = Date.now();
        mine.attach(ws, message.received);
        if (link === mine && mine.socket) setState({ online: true, route: route.name });
      } else ws.terminate();
    };
    ws.on('message', early);
  }
  // This computer's key is not accepted: the same words ssh uses, which native-cli-ssh.js shows as 未开通.
  function refuse(mine) {
    for (const channel of [...mine.channels.values()]) channel.emit('data', 2, Buffer.from('Permission denied (publickey).\r\n'));
    mine.end('refused');
  }
  function released() {
    clearTimeout(idleTimer);
    if (link && !link.channels.size) idleTimer = setTimeout(() => { if (link && !link.channels.size) link.end('idle'); }, idle);
    idleTimer?.unref?.();
  }

  function channel(words) {
    const raw = ensure().open({ words });
    const child = new EventEmitter();
    const pipe = (stream) => new Readable({ read() { const done = this.waiting?.splice(0) || []; for (const size of done) raw.consumed(stream, size); } });
    child.stdout = pipe(1); child.stderr = pipe(2);
    child.stdout.waiting = []; child.stderr.waiting = [];
    child.stdin = new Writable({ write(data, _, done) { raw.send(0, Buffer.from(data), done); }, final(done) { raw.eof(); done(); } });
    child.stdin.on('error', () => {});
    child.exitCode = null; child.killed = false;
    raw.on('data', (stream, data) => {
      const target = stream === 2 ? child.stderr : child.stdout;
      if (target.push(data)) raw.consumed(stream, data.length); else target.waiting.push(data.length);
    });
    raw.on('end', (code) => {
      child.exitCode = code;
      child.stdout.push(null); child.stderr.push(null);
      child.stdin.destroy();
      child.emit('exit', code, null);
      let left = 2;
      let sent = false;
      const close = () => { if (!sent) { sent = true; clearTimeout(force); child.emit('close', code, null); } };
      const force = setTimeout(close, 1000);
      for (const stream of [child.stdout, child.stderr]) stream.once('close', () => { if (--left === 0) close(); });
      released();
    });
    child.kill = () => { child.killed = true; raw.kill(); return true; };
    return child;
  }

  function terminal(words, { cols, rows }) {
    const raw = ensure().open({ words, terminal: true, cols, rows });
    const data = []; const exit = [];
    // Characters split between two frames are kept together, as node-pty does.
    const decoder = new (require('node:string_decoder').StringDecoder)('utf8');
    raw.on('data', (stream, bytes) => { const text = decoder.write(bytes); for (const fn of data) fn(text); raw.consumed(stream, bytes.length); });
    let killed = false;
    raw.on('end', (code) => { released(); for (const fn of exit) fn({ exitCode: killed ? 0 : code ?? 255 }); });
    return { onData: (fn) => { data.push(fn); }, onExit: (fn) => { exit.push(fn); }, write: (text) => raw.send(0, Buffer.from(text, 'utf8')),
      resize: (c, r) => raw.resize(c, r), kill: () => { killed = true; raw.kill(); } };
  }

  // execFile's shape: { stdout, stderr }, or an error with .code and .stderr.
  function run(words, { input, timeout = 20_000, maxBuffer = 256 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      const child = channel(words);
      let stdout = ''; let stderr = '';
      const limit = setTimeout(() => { child.kill(); reject(Object.assign(new Error('连接超时'), { code: 255, stderr })); }, timeout);
      child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-maxBuffer); });
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-maxBuffer); });
      child.on('close', (code) => { clearTimeout(limit); if (code === 0) resolve({ stdout, stderr }); else reject(Object.assign(new Error(stderr.trim() || 'connection_failed'), { code, stderr })); });
      child.stdin.end(input);
    });
  }

  return { channel, terminal, run, get state() { return state; }, close() { link?.end('closed'); } , _link: () => link };
}

module.exports = { createWsClient, checkConfig };
