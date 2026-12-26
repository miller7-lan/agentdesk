const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn, execFileSync } = require('node:child_process');
const WebSocket = require('ws');
const { Link, T, frame, privateKey, publicKey, statement } = require('../orchestrator/ws-link');
const { createWsClient, checkConfig } = require('../orchestrator/ws-client');
const { createGateway } = require('../orchestrator/ws-gateway');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (check()) return; await wait(20); } throw new Error('timed out: ' + check); };
const NAME = 'lite.example';

// The OpenSSH private key file format, as ssh-keygen writes it.
function makeKey(file) {
  const pair = crypto.generateKeyPairSync('ed25519');
  const raw = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const seed = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const str = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(4); size.writeUInt32BE(data.length); return Buffer.concat([size, data]); };
  const pub = Buffer.concat([str('ssh-ed25519'), str(raw)]);
  const inner = Buffer.concat([Buffer.from('0102030401020304', 'hex'), str('ssh-ed25519'), str(raw), str(Buffer.concat([seed, raw])), str('c'), Buffer.from([1, 2, 3])]);
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), str('none'), str('none'), str(''), Buffer.from([0, 0, 0, 1]), str(pub), str(inner)]);
  fs.writeFileSync(file, '-----BEGIN OPENSSH PRIVATE KEY-----\n' + body.toString('base64').replace(/(.{70})/g, '$1\n') + '\n-----END OPENSSH PRIVATE KEY-----\n', { mode: 0o600 });
  return 'ssh-ed25519 ' + pub.toString('base64');
}

// A relay that can cut every connection, and carry only `rate` bytes a second towards the client.
async function relay(port, rate = 0) {
  const open = new Set();
  const server = net.createServer((near) => {
    const far = net.connect(port, '127.0.0.1');
    for (const socket of [near, far]) { open.add(socket); socket.on('error', () => {}); socket.on('close', () => { open.delete(socket); near.destroy(); far.destroy(); }); }
    near.pipe(far);
    if (!rate) far.pipe(near);
    else far.on('data', (data) => { far.pause(); near.write(data); setTimeout(() => far.resume(), data.length / rate * 1000); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, cut() { for (const socket of open) socket.destroy(); }, close() { this.cut(); server.close(); }, open };
}

async function setup(t, { start, keep, rate, known = true, ...more } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-ws-'));
  const keyFile = path.join(dir, 'key');
  const line = makeKey(keyFile);
  const devicesFile = path.join(dir, 'devices.json');
  fs.writeFileSync(devicesFile, JSON.stringify(known ? [{ device: 'pc1', platform: 'win32', key: line }] : []));
  const started = [];
  const gateway = createGateway({ name: NAME, devicesFile, keep, ...more, start: (spec, who) => { started.push([spec, who.device]); return start(spec, who); } });
  await new Promise((resolve) => gateway.server.listen(0, '127.0.0.1', resolve));
  const line1 = await relay(gateway.server.address().port, rate);
  const states = [];
  const client = createWsClient({ config: { name: NAME, port: 8443, host: '127.0.0.1' }, keyFile, dial: () => net.connect(line1.port, '127.0.0.1'), onState: (s) => states.push(s), retry: [0, 50, 100] });
  t.after(() => { client.close(); gateway.close(); line1.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { client, gateway, line: line1, states, started, keyFile, dir, devicesFile };
}
const node = (code) => () => spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });

test('ws: a command, its output streams, input and exit code', async (t) => {
  const { client, started } = await setup(t, { start: node('let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write("got "+s);process.stderr.write("err");process.exitCode=s==="bad"?3:0})') });
  assert.deepEqual(await client.run(['stop', 'claude', 'C1'], { input: '你好' }), { stdout: 'got 你好', stderr: 'err' });
  await assert.rejects(client.run(['x'], { input: 'bad' }), (error) => error.code === 3 && error.stderr === 'err');
  assert.deepEqual(started[0], [{ words: ['stop', 'claude', 'C1'] }, 'pc1']);
});

test('ws: a new version of the app comes over the same connection, also when the line is cut', async (t) => {
  const { client, line, dir, started } = await setup(t, { rate: 8e6, start: ({ words }) => spawn(process.execPath, ['-e',
    'require(process.argv[1]).serve(process.argv[2], { root: process.argv[3] }).catch(() => { process.exitCode = 1; })',
    require.resolve('../orchestrator/client-release'), words.join(' '), path.join(dir, 'copy')], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] }) });
  const data = crypto.randomBytes(4 * 1024 * 1024);
  const file = { name: 'AgentDesk-Lite-9.0.0-setup.exe', size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
  fs.mkdirSync(path.join(dir, 'copy'));
  fs.writeFileSync(path.join(dir, 'copy', file.name), data);
  fs.writeFileSync(path.join(dir, 'copy', 'latest.json'), JSON.stringify({ version: '9.0.0', notes: '- x', files: { 'win-setup': file } }));
  const source = require('../update-source').createUpdateSource({ platform: 'win-setup', cacheDir: path.join(dir, 'cache'),
    openRemote: (words) => client.channel(words), get: () => assert.fail('asked GitHub') });
  const release = await source.latest();
  let cuts = 0;
  const got = await source.download(release, { onProgress: ({ transferred }) => { if (transferred > (cuts + 1) * 1e6 && cuts < 2) { cuts += 1; line.cut(); } } });
  assert.deepEqual(fs.readFileSync(got), data);
  assert.equal(cuts, 2);
  assert.equal(started.length, 2);
});

test('ws: cut again and again, every byte arrives once and in order and nothing is started twice', async (t) => {
  const { client, line, started, states } = await setup(t, { start: node('process.stdin.pipe(process.stdout)') });
  const child = client.channel(['mount', 'computer', 'write']);
  const data = crypto.randomBytes(12 * 1024 * 1024);
  const hash = crypto.createHash('sha256'); let size = 0;
  child.stdout.on('data', (chunk) => { hash.update(chunk); size += chunk.length; });
  let cuts = 0;
  const cutter = setInterval(() => { if (line.open.size) { line.cut(); cuts += 1; } }, 60);
  child.stdin.end(data);
  setTimeout(() => clearInterval(cutter), 1500);
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearInterval(cutter);
  assert.equal(code, 0); assert.equal(size, data.length);
  assert.equal(hash.digest('hex'), crypto.createHash('sha256').update(data).digest('hex'));
  assert.equal(started.length, 1); assert.ok(cuts >= 2, 'cuts ' + cuts); assert.ok(states.filter((s) => s.online).length >= 2);
});

test('ws: away longer than the server keeps the session: channels end with 255, new ones work', async (t) => {
  const { client, line, gateway } = await setup(t, { keep: 100, start: node('process.stdin.pipe(process.stdout)') });
  const term = client.terminal(['cli'], { cols: 80, rows: 24 });
  let text = ''; let exit = null;
  term.onData((d) => { text += d; }); term.onExit((e) => { exit = e.exitCode; });
  term.write('一'); await until(() => text === '一');
  const [session] = gateway.sessions.values();
  line.cut();
  session.link.end('expired');
  await until(() => exit !== null);
  assert.equal(exit, 255);
  assert.equal((await client.run(['again'], { input: 'ok' })).stdout, 'ok');
});

test('ws: a terminal stays usable while a large file is on the way over a slow line', async (t) => {
  const { client } = await setup(t, { rate: 400 * 1024, start: (spec) => node(spec.terminal ? 'process.stdin.pipe(process.stdout)' : 'process.stdout.write(Buffer.alloc(8*1024*1024));process.stdin.resume()')() });
  const bulk = client.channel(['bulk']); let got = 0;
  bulk.stdout.on('data', (chunk) => { got += chunk.length; });
  const term = client.terminal(['cli'], { cols: 80, rows: 24 });
  let text = ''; term.onData((d) => { text += d; });
  await until(() => got > 1024 * 1024);
  const times = [];
  for (let n = 0; n < 5; n++) { text = ''; const at = Date.now(); term.write('k'); await until(() => text === 'k'); times.push(Date.now() - at); await wait(50); }
  assert.ok(got < 8 * 1024 * 1024, 'still busy');
  assert.ok(Math.max(...times) < 2000, 'keystrokes took ' + times);
  bulk.kill();
});

test('ws: backpressure: a reader that stops stops the sender', async (t) => {
  const { client, gateway } = await setup(t, { start: node('process.stdout.write(Buffer.alloc(20*1024*1024),()=>process.exit(0))') });
  const child = client.channel(['bulk']);
  await wait(700);
  const [session] = gateway.sessions.values();
  assert.ok(session.link.unackedBytes <= 2 * 1024 * 1024);
  let size = 0; child.stdout.on('data', (chunk) => { size += chunk.length; });
  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(size, 20 * 1024 * 1024);
});

test('ws: an unknown device is refused with the words ssh uses', async (t) => {
  const { client, started } = await setup(t, { known: false, start: node('') });
  await assert.rejects(client.run(['x']), (error) => error.code === 255 && /Permission denied \(publickey/.test(error.stderr));
  assert.equal(started.length, 0);
});

test('ws: a signature is good for one socket, one name and one session; repeated failures are blocked', async (t) => {
  const { gateway, keyFile, started } = await setup(t, { start: node(''), maxFailures: 4 });
  const key = privateKey(fs.readFileSync(keyFile, 'utf8'));
  const pub = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const session = 'a'.repeat(32);
  const url = `ws://127.0.0.1:${gateway.server.address().port}/link`;
  const say = (make) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url); ws.on('error', reject);
    let hello = null;
    ws.on('message', (data) => { const m = JSON.parse(data); if (hello) { resolve([m.t, hello]); ws.terminate(); return; } hello = make(m.nonce); ws.send(JSON.stringify(hello)); });
  });
  const sign = (nonce, name = NAME, signed = session) => ({ t: 'hello', session, resume: false, received: 0, key: pub, signature: crypto.sign(null, statement({ name, nonce, session: signed, resume: false, received: 0 }), key).toString('base64') });
  const [ok, used] = await say((nonce) => sign(nonce));
  assert.equal(ok, 'welcome');
  assert.equal((await say(() => used))[0], 'refused', 'replayed');
  assert.equal((await say((nonce) => sign(nonce, 'other.example')))[0], 'refused', 'another server');
  assert.equal((await say((nonce) => sign(nonce, NAME, 'b'.repeat(32))))[0], 'refused', 'another session');
  assert.equal((await say((nonce) => ({ ...sign(nonce), key: 'AAAA' })))[0], 'refused');
  await assert.rejects(say((nonce) => sign(nonce)), /403/);
  assert.equal(started.length, 0);
});

test('ws: the backup is used when the direct way fails, and direct is tried first again', async (t) => {
  const { gateway, keyFile } = await setup(t, { start: node('process.stdin.pipe(process.stdout)') });
  const line = await relay(gateway.server.address().port);
  let direct = false; const states = [];
  const dead = net.createServer((s) => s.destroy()); await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  const client = createWsClient({ config: { name: NAME, port: 8443, host: '10.0.0.1', backup: { host: '10.0.0.2', port: 28444 } }, keyFile, retry: [0, 20, 40], onState: (s) => states.push(s.route),
    dial: ({ host, port, servername }) => { assert.equal(servername, NAME); assert.equal(port, host === '10.0.0.1' ? 8443 : 28444); return net.connect(host === '10.0.0.2' || direct ? line.port : dead.address().port, '127.0.0.1'); } });
  t.after(() => { client.close(); line.close(); dead.close(); });
  assert.equal((await client.run(['a'], { input: '1' })).stdout, '1');
  assert.equal(states.at(-1), 'backup');
  const child = client.channel(['b']); child.stdout.resume();
  direct = true; line.cut();
  await until(() => states.at(-1) === 'direct');
  child.kill();
});

test('ws: a direct way that never answers is given up early for the backup', async (t) => {
  const { gateway, keyFile } = await setup(t, { start: node('process.stdin.pipe(process.stdout)') });
  const silent = net.createServer((s) => s.on('error', () => {})); await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  const client = createWsClient({ config: { name: NAME, port: 8443, host: '10.0.0.1', backup: { host: '10.0.0.2', port: 28444 } }, keyFile, retry: [0, 20, 40], firstTry: 200,
    dial: ({ host }) => net.connect(host === '10.0.0.2' ? gateway.server.address().port : silent.address().port, '127.0.0.1') });
  t.after(() => { client.close(); silent.close(); });
  const at = Date.now();
  assert.equal((await client.run(['a'], { input: '1' })).stdout, '1');
  assert.equal(client.state.route, 'backup'); assert.ok(Date.now() - at < 5000);
});

test('ws: quitting ends the session at once; a new start replaces one left waiting', async (t) => {
  const { client, gateway, line, keyFile } = await setup(t, { start: node('process.stdin.pipe(process.stdout)') });
  assert.equal((await client.run(['a'], { input: '1' })).stdout, '1');
  assert.equal(gateway.sessions.size, 1);
  client.close(); await until(() => gateway.sessions.size === 0);
  const lost = createWsClient({ config: { name: NAME, port: 8443 }, keyFile, retry: [0, 100_000], dial: () => net.connect(line.port, '127.0.0.1') });
  const child = lost.channel(['b']); child.stdout.resume(); await until(() => gateway.sessions.size === 1 && [...gateway.sessions.values()][0].link.channels.size === 1);
  const [old] = gateway.sessions.values();
  line.cut(); await until(() => !old.link.socket);
  const again = createWsClient({ config: { name: NAME, port: 8443 }, keyFile, dial: () => net.connect(line.port, '127.0.0.1') });
  assert.equal((await again.run(['c'], { input: '2' })).stdout, '2');
  assert.equal(old.link.ended, true);
  lost.close(); again.close();
});

test('ws: frames out of order, repeated or unexpected', () => {
  const socket = Object.assign(new EventEmitter(), { sent: [], send(d) { this.sent.push(d); }, terminate() { this.dead = true; }, close() {} });
  const link = new Link(); const opened = []; const seen = [];
  link.on('open', (c) => { opened.push(c); c.on('data', (_, d) => seen.push(d.toString())); });
  link.attach(socket, 0);
  const open = frame(T.OPEN, 1, 7, Buffer.from('{"words":["x"]}'));
  socket.emit('message', open, true); socket.emit('message', open, true);
  socket.emit('message', frame(T.DATA, 2, 7, Buffer.from('\0hi')), true); socket.emit('message', frame(T.DATA, 2, 7, Buffer.from('\0hi')), true);
  assert.deepEqual([opened.length, seen], [1, ['hi']]);
  socket.emit('message', frame(T.DATA, 4, 7, Buffer.from('\0no')), true);
  assert.equal(socket.dead, true, 'a gap drops the socket'); assert.equal(link.received, 2);
  const next = Object.assign(new EventEmitter(), { send() {}, terminate() { this.dead = true; }, close() {} });
  link.attach(next, 0);
  next.emit('message', frame(T.ACK, 99, 0), true);
  assert.equal(next.dead, true, 'confirming what was never sent');
  link.attach(next, 50); assert.equal(link.ended, true);
});

test('ws: configuration and keys are checked', { skip: process.platform === 'win32' }, (t) => {
  assert.throws(() => checkConfig({ name: 'a b', port: 1 })); assert.throws(() => checkConfig({ name: 'a', port: 99999 }));
  assert.throws(() => checkConfig({ name: 'a', port: 1, backup: { host: 'x' } }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-ws-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(dir, 'k')]);
  const key = privateKey(fs.readFileSync(path.join(dir, 'k'), 'utf8'));
  assert.ok(crypto.verify(null, Buffer.from('x'), publicKey(fs.readFileSync(path.join(dir, 'k.pub'), 'utf8')), crypto.sign(null, Buffer.from('x'), key)));
});
