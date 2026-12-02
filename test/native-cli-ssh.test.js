const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { parseRequest, sessionArgs, sessionExists, checkRecord, findNewSession } = require('../orchestrator/agentdesk-cli');
const { line } = require('../orchestrator/agentdesk-cli-keys');
const { createNativeCli } = require('../orchestrator/native-cli-ssh');

const hex = (text) => Buffer.from(text).toString('hex');

test('VPS2 entry: the device comes from the forced command, the request is checked word by word', () => {
  const env = { AGENTDESK_DEVICE: 'mac', AGENTDESK_PLATFORM: 'darwin' };
  const request = parseRequest(`cli claude C123 p-1 ${hex('作业')} write`, env);
  assert.deepEqual([request.device, request.provider, request.chatId, request.name, request.writable], ['mac', 'claude', 'C123', '作业', true]);
  for (const bad of ['bash', `cli gemini C1 p1 ${hex('x')} write`, `cli claude ../x p1 ${hex('x')} write`, `cli claude C1 p1 zz write`,
    `cli claude C1 p1 ${hex('x')} root`, `cli claude C1 p1 ${hex('x')} write; rm -rf /`]) {
    assert.throws(() => parseRequest(bad, env), undefined, bad);
  }
  assert.throws(() => parseRequest(`cli claude C1 p1 ${hex('x')} write`, {}), /cli_device_missing/);
  assert.equal(parseRequest(`cli codex C1 p1 ${hex('x')} write local`, env).local, true, 'works in the computer\'s own folder');
  assert.equal(parseRequest(`cli codex C1 p1 ${hex('x')} write`, env).local, false, '0.5.0-0.5.2 clients: VPS2 folder');
  assert.throws(() => parseRequest(`cli codex C1 p1 ${hex('x')} write /etc`, env), /cli_place_invalid/);
  const win = { AGENTDESK_DEVICE: 'win', AGENTDESK_PLATFORM: 'win32' };
  const whole = parseRequest(`cli codex C1 p1 ${hex('ICT')} write pc ${hex('C:\\Users\\me\\Desktop\\ICT')}`, win);
  assert.deepEqual([whole.computer, whole.start], [true, '/c/Users/me/Desktop/ICT'], 'the whole computer, starting in the project');
  assert.equal(parseRequest(`cli codex C1 p1 ${hex('p')} write pc ${hex('/Users/me/p')}`, env).start, '/Users/me/p', 'a Mac keeps its own paths');
  for (const bad of ['C:\\..\\Windows', 'relative\\x', '\\\\server\\share']) {
    assert.throws(() => parseRequest(`cli codex C1 p1 ${hex('p')} write pc ${hex(bad)}`, win), /cli_root_invalid/, bad);
  }
  for (const bad of ['/etc/passwd', '/Users/../etc', '/Users/me/../../etc']) {
    assert.throws(() => parseRequest(`cli codex C1 p1 ${hex('p')} write pc ${hex(bad)}`, env), /cli_root_invalid/, bad);
  }
  assert.throws(() => parseRequest(`cli codex C1 p1 ${hex('p')} write pc`, env), /cli_place_invalid/, 'pc needs the folder');
});

test('VPS2 entry: each chat continues its own conversation', () => {
  assert.deepEqual(sessionArgs('claude', { session: 'u1', started: false }), ['--session-id', 'u1']);
  assert.deepEqual(sessionArgs('claude', { session: 'u1', started: true }), ['--resume', 'u1']);
  assert.deepEqual(sessionArgs('antigravity', { session: 'conv' }), ['--conversation', 'conv']);
  assert.deepEqual(sessionArgs('antigravity', {}), []);
});

test('VPS2 entry: a remembered conversation the CLI does not have is dropped, not passed on', (t) => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-cli-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = (n) => `${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)}`;
  const put = (...parts) => { fs.mkdirSync(path.join(home, ...parts.slice(0, -1)), { recursive: true }); fs.writeFileSync(path.join(home, ...parts), ''); };
  put('.gemini', 'antigravity', 'conversations', id(5) + '.pb');
  for (const until = Date.now() + 30; Date.now() < until;);   // id(1) is the newer conversation
  put('.gemini', 'antigravity-cli', 'conversations', id(1) + '.db');   // where agy 1.5 writes (seen live 2026-11-28)
  put('.claude', 'projects', '-work-x', id(2) + '.jsonl');
  put('.codex', 'sessions', '2026', '11', '28', `rollout-2026-11-28T10-00-00-${id(3)}.jsonl`);
  fs.mkdirSync(path.join(home, '.grok', 'sessions', '%2Fwork', id(4)), { recursive: true });
  assert.equal(sessionExists('antigravity', home, id(1)), true);
  assert.equal(sessionExists('antigravity', home, id(5)), true);
  assert.equal(sessionExists('claude', home, id(2)), true);
  assert.equal(sessionExists('codex', home, id(3)), true);
  assert.equal(sessionExists('grok', home, id(4)), true);
  for (const p of ['antigravity', 'claude', 'codex', 'grok']) assert.equal(sessionExists(p, home, id(9)), false);
  // The 2026-11-28 bug: an invented id was passed as `agy --conversation` → "conversation … not found" every time.
  assert.deepEqual(sessionArgs('antigravity', checkRecord('antigravity', { session: id(9), started: false }, home)), []);
  assert.deepEqual(sessionArgs('antigravity', checkRecord('antigravity', { session: id(1) }, home)), ['--conversation', id(1)]);
  assert.equal(checkRecord('codex', { session: id(9) }, home).session, null);
  assert.equal(checkRecord('codex', { session: id(3) }, home).session, id(3));
  // Claude/Grok keep their chosen id; a session never written starts with it instead of resuming it.
  assert.deepEqual(sessionArgs('claude', checkRecord('claude', { session: id(9), started: true }, home)), ['--session-id', id(9)]);
  assert.deepEqual(sessionArgs('claude', checkRecord('claude', { session: id(2), started: true }, home)), ['--resume', id(2)]);
  assert.deepEqual(sessionArgs('grok', checkRecord('grok', { session: id(4), started: true }, home)), ['--resume', id(4)]);
  // A new Antigravity conversation is found where agy writes it.
  assert.equal(findNewSession('antigravity', { home, since: 0 }), id(1));
});

test('CLI key line: terminal allowed, one forced program, identity fixed, never root', () => {
  const entry = line('mac', 'darwin', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample agentdesk-cli');
  assert.match(entry, /^restrict,pty,command="\/usr\/bin\/env AGENTDESK_DEVICE=mac AGENTDESK_PLATFORM=darwin \/opt\/agentdesk-orchestrator\/node \/opt\/agentdesk-orchestrator\/agentdesk-cli\.js" ssh-ed25519 \S+ agentdesk-mac-cli$/);
  assert.throws(() => line('mac', 'darwin', 'ssh-rsa AAAA'), /invalid_public_key/);
  assert.throws(() => line('../x', 'darwin', 'ssh-ed25519 AAAA'), /invalid_device/);
});

function fakePty() {
  const spawned = [];
  return { spawned, spawn(file, args, options) {
    const events = new EventEmitter();
    const term = { file, args, options, written: [], sizes: [], killed: false,
      onData: (f) => events.on('data', f), onExit: (f) => events.on('exit', f),
      write: (data) => term.written.push(data), resize: (c, r) => term.sizes.push([c, r]), kill: () => { term.killed = true; },
      emit: (name, value) => events.emit(name, value) };
    spawned.push(term);
    return term;
  } };
}

test('client: a terminal ssh (-tt) to agentdesk@vps2, reconnects after a drop, refusal means not enabled', async (t) => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-ssh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'cli_ed25519');
  if (require('node:child_process').spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyFile]).status !== 0) { t.skip('no ssh-keygen'); return; }
  const pty = fakePty();
  const states = [];
  const cli = createNativeCli({ pty, keyFile, loadConfig: () => ({ host: 'vps2.example', port: 22, knownHosts: path.join(dir, 'kh') }),
    onEvent: (event) => { if (event.type === 'state') states.push(event.state); } });
  await cli.call('open', { provider: 'grok', chatId: 'C1', projectId: 'p1', name: '项目', cols: 100, rows: 30 });
  const first = pty.spawned[0];
  assert.ok(first.args.includes('-tt') && !first.args.includes('-T'), 'a terminal session');
  assert.deepEqual(first.args.slice(-8), ['agentdesk@vps2.example', 'cli', 'grok', 'C1', 'p1', hex('项目'), 'write', 'vps']);
  first.emit('data', 'Grok screen');
  assert.equal(states.at(-1), 'ready');
  await cli.call('input', { key: 'grok:p1:C1', data: 'hi\r' });
  assert.deepEqual(first.written, ['hi\r']);
  first.emit('exit', { exitCode: 255 });                       // network drop
  assert.equal(states.at(-1), 'reconnecting');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(pty.spawned.length, 2, 'tried again by itself');
  pty.spawned[1].emit('data', 'Grok screen again');
  assert.equal(states.at(-1), 'ready');
  pty.spawned[1].emit('exit', { exitCode: 0 });                // the CLI itself ended
  assert.equal(states.at(-1), 'exited');

  // VPS2 printed why it could not start, then gave up: a failed start (reported to the repair assistant), not an end.
  await cli.call('open', { provider: 'claude', chatId: 'C3', projectId: 'p1', name: 'x' });
  const broken = pty.spawned.at(-1);
  broken.emit('data', '\x1b[2mAgentDesk：cli_project_mismatch\x1b[0m\r\n');
  assert.equal(states.at(-1), 'ready');
  broken.emit('exit', { exitCode: 1 });
  assert.equal(states.at(-1), 'failed');
  assert.equal((await cli.call('status', { provider: 'claude', chatId: 'C3', projectId: 'p1' })).error, 'AgentDesk：cli_project_mismatch');

  await cli.call('open', { provider: 'claude', chatId: 'C2', projectId: 'p1', name: 'x' });
  const refused = pty.spawned.at(-1);
  refused.emit('data', 'agentdesk@vps2.example: Permission denied (publickey).\r\n');
  refused.emit('exit', { exitCode: 255 });
  assert.equal(states.at(-1), 'not_enabled');
});

test('group transfers fail over on a direct SSH disconnect and restart the file from byte zero', { skip: process.platform === 'win32' }, (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-group-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ssh = path.join(dir, 'ssh');
  const fixture = path.join(dir, 'fixture');
  const seen = path.join(dir, 'seen');
  fs.writeFileSync(fixture, 'bundle');
  fs.writeFileSync(ssh, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const jump = args.some((arg) => arg.startsWith('ProxyCommand='));
const op = args.find((arg) => arg.startsWith('group-'));
const bytes = fs.readFileSync(0).toString();
fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify([op, jump, bytes]) + '\\n');
if (args.includes('unauthorized')) {
  process.stderr.write('Permission denied (publickey).\\n');
  process.exitCode = 255;
} else if (!jump) {
  if (op === 'group-get') process.stdout.write('partial and longer than the complete result');
  process.stderr.write('Connection closed by vps2.example port 22\\n');
  process.exitCode = 255;
} else if (op === 'group-put') {
  console.log('a'.repeat(40));
} else if (op === 'group-get') {
  process.stdout.write('result');
}
`, { mode: 0o755 });
  const native = path.join(__dirname, '..', 'orchestrator', 'native-cli-ssh.js');
  const script = `
    const { createNativeCli } = require(${JSON.stringify(native)});
    const { resetRoutes } = require(${JSON.stringify(path.join(__dirname, '..', 'orchestrator', 'ssh-route.js'))});
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const file = ${JSON.stringify(fixture)};
    const cli = createNativeCli({ pty: null, keyFile: file, loadConfig: () => ({
      host: 'vps2.example', knownHosts: file, jump: { host: 'vps1.example', user: 'jump', key: file, knownHosts: file }
    }) });
    (async () => {
      await assert.rejects(cli.groupPut({ workspace: 'unauthorized', taskId: 'qa', file }), /Permission denied/);
      assert.equal(await cli.groupPut({ workspace: 'qa', taskId: 'qa', file }), 'a'.repeat(40));
      resetRoutes();
      const result = file + '.result';
      await cli.groupGet({ workspace: 'qa', taskId: 'qa', file: result });
      assert.equal(fs.readFileSync(result, 'utf8'), 'result');
      resetRoutes();
      await cli.groupVerify({ workspace: 'qa', taskId: 'qa', file });
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `;
  const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, AGENTDESK_SSH: ssh } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readFileSync(seen, 'utf8').trim().split('\n').map(JSON.parse), [
    ['group-put', false, 'bundle'],
    ['group-put', false, 'bundle'], ['group-put', true, 'bundle'],
    ['group-get', false, ''], ['group-get', true, ''],
    ['group-verify', false, 'bundle'], ['group-verify', true, 'bundle'],
  ]);
});
