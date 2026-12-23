#!/usr/bin/env node
// The server's side of ws-link.js, behind an HTTPS reverse proxy: a device proves its ed25519 key and may then start
// exactly what its ssh key could: agentdesk-cli.js with the device fixed here (devices file, written by root):
//   [{ "device": "...", "platform": "win32|darwin", "key": "ssh-ed25519 AAAA…" }]
// Channels survive a dropped socket for KEEP_MS. Logs name connections and channel kinds, never their contents.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { Link, MAX_PAYLOAD, publicKey, statement } = require('./ws-link');

const KEEP_MS = 10 * 60_000;
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function readDevices(file) {
  const devices = new Map();
  for (const { device, platform, key } of JSON.parse(fs.readFileSync(file, 'utf8'))) {
    if (!DEVICE.test(device) || !['win32', 'darwin'].includes(platform)) throw new Error('bad_device');
    const parsed = publicKey(key);
    devices.set(parsed.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64'), { device, platform, key: parsed });
  }
  return devices;
}

function startCli({ words, terminal, cols, rows }, { device, platform }, { program = path.join(__dirname, 'agentdesk-cli.js') } = {}) {
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/', LANG: 'C.UTF-8', AGENTDESK_DEVICE: device, AGENTDESK_PLATFORM: platform,
    SSH_ORIGINAL_COMMAND: words.join(' '), ...(terminal && { TERM: 'xterm-256color', COLORTERM: 'truecolor' }) };
  if (!terminal) return spawn(process.execPath, [program], { env, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
  return spawn('/usr/bin/python3', ['-I', path.join(__dirname, 'pty-run.py'), String(cols | 0 || 120), String(rows | 0 || 32), '--', process.execPath, program],
    { env, cwd: '/', stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
}

function serve(channel, who, start, log) {
  const { words, terminal } = channel.spec || {};
  if (!Array.isArray(words) || !words.length || words.length > 12 || words.some((word) => typeof word !== 'string' || !/^[\x21-\x7e]{1,1200}$/.test(word))) { channel.exit(2); return; }
  log(`channel ${who.device} ${words[0]}`);
  const child = start(channel.spec, who);
  let ended = false;
  for (const [stream, source] of [[1, child.stdout], [2, child.stderr]]) {
    source.on('data', (data) => { source.pause(); channel.send(stream, data, () => source.resume()); });
  }
  for (const stream of child.stdio) stream?.on('error', () => {});
  channel.on('data', (stream, data) => { if (stream === 0) child.stdin.write(data, () => channel.consumed(0, data.length)); });
  channel.on('eof', () => child.stdin.end());
  if (terminal) channel.on('resize', (cols, rows) => child.stdio[3].write(`${cols | 0} ${rows | 0}\n`));
  channel.on('end', () => {
    if (ended) return;
    child.stdout.resume(); child.stderr.resume();
    child.stdin.end();                     // a terminal program gets SIGHUP from pty-run.py
    if (!terminal) child.kill('SIGHUP');
    setTimeout(() => { if (!ended) child.kill('SIGTERM'); }, 5000).unref();
  });
  child.on('error', () => { ended = true; channel.exit(70); });
  child.on('close', (code) => { ended = true; channel.exit(code ?? 1); });
}

function createGateway({ name, devicesFile, start = startCli, keep = KEEP_MS, log = () => {}, authTimeout = 10_000, maxPending = 32, maxFailures = 10 }) {
  const sessions = new Map();         // session id -> { who, link, timer }
  const pending = new Map();          // sockets that have not proved a key -> address
  const failures = new Map();         // address -> { count, until }
  const server = http.createServer((_, response) => { response.writeHead(404).end(); });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_PAYLOAD });
  const address = (request) => String(request.headers['x-forwarded-for'] || request.socket.remoteAddress).split(',').pop().trim();
  const blocked = (from) => { const entry = failures.get(from); if (entry && entry.until < Date.now()) failures.delete(from); return (failures.get(from)?.count || 0) >= maxFailures; };
  server.on('upgrade', (request, socket, head) => {
    const from = address(request);
    if (request.url !== '/link' || pending.size >= maxPending || blocked(from)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(request, socket, head, (ws) => greet(ws, from));
  });
  function greet(ws, from) {
    const nonce = crypto.randomBytes(32).toString('base64');
    pending.set(ws, from);
    const limit = setTimeout(() => ws.terminate(), authTimeout);
    ws.on('error', () => {});
    ws.on('close', () => { clearTimeout(limit); pending.delete(ws); });
    ws.once('message', (data, binary) => {
      clearTimeout(limit); pending.delete(ws);
      let hello; let who = null;
      try {
        if (binary || data.length > 2048) throw new Error();
        hello = JSON.parse(data.toString());
        if (hello.t !== 'hello' || !/^[0-9a-f]{32}$/.test(hello.session) || !Number.isInteger(hello.received) || hello.received < 0) throw new Error();
        const known = readDevices(devicesFile).get(hello.key);      // read each time: a removed device is out at once
        if (known && crypto.verify(null, statement({ name, nonce, session: hello.session, resume: hello.resume === true, received: hello.received }),
          known.key, Buffer.from(String(hello.signature), 'base64'))) who = known;
      } catch {}
      if (!who) {
        const entry = failures.get(from) || { count: 0 };
        if (failures.size > 10_000) failures.clear();
        failures.set(from, { count: entry.count + 1, until: Date.now() + 10 * 60_000 });
        log('refused'); ws.send('{"t":"refused"}', () => ws.close()); return;
      }
      let session = sessions.get(hello.session);
      if (session && session.who.device !== who.device) { ws.terminate(); return; }
      if (!session && hello.resume === true) { ws.send('{"t":"gone"}', () => ws.close()); return; }
      if (!session) {
        // AgentDesk on this computer was started again: what its last run left waiting is over.
        for (const { who: other, link } of [...sessions.values()]) if (other.device === who.device && !link.socket) link.end('replaced');
        session = { who, link: new Link(), timer: null };
        sessions.set(hello.session, session);
        const { link } = session;
        link.on('open', (channel) => { if ([...sessions.values()].filter((item) => item.who.device === who.device).reduce((sum, item) => sum + item.link.channels.size, 0) > 64) channel.exit(255); else serve(channel, who, start, log); });
        link.on('offline', () => { log(`offline ${who.device}`); clearTimeout(session.timer); session.timer = setTimeout(() => link.end('expired'), keep); });
        link.on('ended', (reason) => { clearTimeout(session.timer); sessions.delete(hello.session); log(`ended ${who.device} ${reason}`); });
      }
      session.link.drop();                // an older socket this side has not noticed is dead
      clearTimeout(session.timer);
      ws.send(JSON.stringify({ t: 'welcome', received: session.link.received }));
      session.link.attach(ws, hello.received);
      log(`online ${who.device}${hello.resume ? ' resumed' : ''}`);
    });
    ws.send(JSON.stringify({ t: 'challenge', nonce }));
  }
  // A device taken off the list loses its open connections too.
  const sweep = setInterval(() => {
    if (!sessions.size) return;
    let known; try { known = new Set([...readDevices(devicesFile).values()].map((item) => item.device)); } catch { return; }
    for (const { who, link } of [...sessions.values()]) if (!known.has(who.device)) link.end('removed');
  }, 30_000);
  sweep.unref();
  return { server, sessions, close() { clearInterval(sweep); for (const { link } of [...sessions.values()]) link.end('shutdown'); wss.close(); server.close(); } };
}

if (require.main === module) {
  const { WS_NAME: name, WS_PORT: port, WS_DEVICES: devicesFile } = process.env;
  readDevices(devicesFile);
  const gateway = createGateway({ name, devicesFile, log: (text) => console.log(text) });
  gateway.server.listen(Number(port), '127.0.0.1');
  process.on('SIGTERM', () => { gateway.close(); setTimeout(() => process.exit(0), 500); });
}
module.exports = { createGateway, readDevices, startCli };
