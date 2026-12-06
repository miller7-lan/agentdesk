const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { register, verifyBridge, defaultDevice, checkTarget } = require('../lite-setup');

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyBlobForTestsOnly0123456789abcd agentdesk-cli';

// A pty that plays the server: prompts, records what was typed, then prints `reply` and exits with `code`.
function fakePty(script) {
  const calls = [];
  return {
    calls,
    spawn(file, args) {
      const data = [], exit = [];
      const typed = [];
      calls.push({ file, args, typed });
      const term = {
        onData: (fn) => data.push(fn), onExit: (fn) => exit.push(fn), kill() {},
        write(text) { typed.push(text); setImmediate(() => script.onWrite?.(term, typed.length)); },
        emit: (text) => data.forEach((fn) => fn(text)),
        exit: (exitCode) => exit.forEach((fn) => fn({ exitCode })),
      };
      setImmediate(() => script.start(term));
      return term;
    },
  };
}
const base = { host: 'vps.example.com', port: 22, user: 'root', knownHosts: '/tmp/kh', device: 'my-mac', platform: 'darwin', publicKey: KEY };

test('password login answers the ssh prompt once and registers the key', async () => {
  const pty = fakePty({
    start: (t) => t.emit("root@vps.example.com's password: "),
    onWrite: (t) => { t.emit('\r\nadded agentdesk-my-mac-cli\r\n'); t.exit(0); },
  });
  assert.deepEqual(await register({ ...base, password: 'secret', pty }), { device: 'my-mac' });
  const [{ args, typed }] = pty.calls;
  assert.deepEqual(typed, ['secret\r']);
  assert.ok(args.includes('PubkeyAuthentication=no'));
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  const command = args.at(-1);
  assert.match(command, /^\/opt\/agentdesk-orchestrator\/node \/opt\/agentdesk-orchestrator\/agentdesk-cli-keys\.js add my-mac darwin 'ssh-ed25519 [A-Za-z0-9+/]+=*'$/);
});

test('a non-root account goes through sudo and gets the same password', async () => {
  const pty = fakePty({
    start: (t) => t.emit('Password: '),
    onWrite: (t, n) => { if (n === 1) t.emit('\r\nAGENTDESK_SUDO:'); else { t.emit('\r\nunchanged\r\n'); t.exit(0); } },
  });
  await register({ ...base, user: 'admin', password: 'pw', pty });
  assert.deepEqual(pty.calls[0].typed, ['pw\r', 'pw\r']);
  assert.match(pty.calls[0].args.at(-1), /^sudo -p 'AGENTDESK_SUDO:' /);
});

test('key login uses only the chosen key and answers its passphrase', async () => {
  const pty = fakePty({
    start: (t) => t.emit("Enter passphrase for key '/home/me/.ssh/id_ed25519': "),
    onWrite: (t) => { t.emit('\r\nadded agentdesk-my-mac-cli\r\n'); t.exit(0); },
  });
  await register({ ...base, keyFile: '/home/me/.ssh/id_ed25519', password: 'phrase', pty });
  const { args, typed } = pty.calls[0];
  assert.deepEqual(typed, ['phrase\r']);
  assert.equal(args[args.indexOf('-i') + 1], '/home/me/.ssh/id_ed25519');
  assert.ok(args.includes('IdentitiesOnly=yes') && args.includes('PreferredAuthentications=publickey'));
});

test('failures are explained in plain words', async () => {
  const cases = [
    ['Permission denied (publickey,password).', /密码错误/],
    ['Host key verification failed.', /指纹/],
    ['bash: /opt/agentdesk-orchestrator/node: No such file or directory', /README/],
    ['key_already_used_by_another_entry', /设备名/],
  ];
  for (const [said, expected] of cases) {
    const pty = fakePty({ start: (t) => { t.emit(said + '\r\n'); t.exit(1); } });
    await assert.rejects(register({ ...base, pty }), expected);
  }
});

test('bad input is refused before anything runs', async () => {
  const pty = fakePty({ start: () => assert.fail('must not run') });
  await assert.rejects(register({ ...base, host: 'bad host;rm', pty }), /地址/);
  await assert.rejects(register({ ...base, device: '-x', pty }), /设备名/);
  await assert.rejects(register({ ...base, publicKey: 'ssh-rsa AAAA', pty }), /钥匙/);
  await assert.rejects(register({ ...base, platform: 'linux', pty }), /Windows 和 Mac/);
  assert.equal(pty.calls.length, 0);
});

function fakeBridge(play) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; };
  setImmediate(() => play(child));
  return child;
}

test('the reverse channel counts as ready when the server says so', async () => {
  let child;
  await verifyBridge(() => (child = fakeBridge((c) => c.stdout.write('{"op":"ready"}\n'))));
  assert.equal(child.killed, true);
});

test('a refused device key is reported as not opened', async () => {
  await assert.rejects(verifyBridge(() => fakeBridge((c) => {
    c.stderr.write('agentdesk@vps: Permission denied (publickey).\n');
    setImmediate(() => c.emit('close', 255));
  })), /没有开通/);
});

test('defaults and target checks', () => {
  assert.equal(defaultDevice('Zixuans-MacBook-Air.local'), 'Zixuans-MacBook-Air');
  assert.equal(defaultDevice('我的电脑'), 'pc');
  assert.deepEqual(checkTarget({ host: ' vps.example.com ', port: '2222' }), { host: 'vps.example.com', port: 2222 });
  assert.throws(() => checkTarget({ host: 'x', port: 70000 }), /端口/);
});
