const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const hex = (text) => Buffer.from(text).toString('hex');
const cliPath = path.join(__dirname, '..', 'orchestrator', 'agentdesk-cli.js');

// Runs VPS2's `upload` in a child process (it ends the process itself), with `input` on stdin.
function serverUpload(state, command, input) {
  const script = `require(${JSON.stringify(cliPath)}).upload(${JSON.stringify(command)}, { AGENTDESK_DEVICE: 'lenovo' }, ${JSON.stringify(state)})`;
  return spawnSync(process.execPath, ['-e', script], { input, encoding: 'utf8' });
}

test('VPS2 upload: keeps a complete file, refuses an empty or short one (Windows ssh.exe sent 0 bytes)', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-upload-state-'));
  try {
    const folder = path.join(state, 'cli-chats', 'lenovo', 'uploads', 'C1');
    const ok = serverUpload(state, `upload C1 ${hex('p')} ${hex('hw6.pdf')} 5`, 'hello');
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), '/uploads/hw6.pdf');
    assert.equal(fs.readFileSync(path.join(folder, 'hw6.pdf'), 'utf8'), 'hello');

    const legacy = serverUpload(state, `upload C1 ${hex('p')} ${hex('old.txt')}`, 'abc');
    assert.equal(legacy.status, 0, 'clients up to 0.5.20 send no size');
    assert.equal(legacy.stdout.trim(), '/uploads/old.txt');

    const empty = serverUpload(state, `upload C1 ${hex('p')} ${hex('empty.pdf')}`, '');
    assert.equal(empty.status, 4);
    assert.match(empty.stderr, /upload_incomplete/);
    assert.equal(fs.existsSync(path.join(folder, 'empty.pdf')), false, 'no 0-byte file left behind');

    const short = serverUpload(state, `upload C1 ${hex('p')} ${hex('short.pdf')} 10`, 'hello');
    assert.equal(short.status, 4);
    assert.equal(fs.existsSync(path.join(folder, 'short.pdf')), false);

    for (const bad of ['0', '-1', '1e3', 'abc']) {
      assert.equal(serverUpload(state, `upload C1 ${hex('p')} ${hex('x')} ${bad}`, 'x').status, 2, bad);
    }
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
});

test('client upload: sends the file from a temporary file (not a pipe) with its size, and cleans up', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-upload-client-'));
  try {
    // Fake ssh: records whether stdin is a regular file, the size argument, and the bytes; answers like VPS2.
    const fake = path.join(dir, 'fake-ssh');
    fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const stat = fs.fstatSync(0);
const data = fs.readFileSync(0);
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(path.join(dir, 'seen.json'))}, JSON.stringify({ file: stat.isFile(), size: args[args.length - 1], got: data.toString('utf8') }));
process.stdout.write('/uploads/a.txt\\n');
`, { mode: 0o755 });
    const tmpRoot = path.join(dir, 'tmp');
    fs.mkdirSync(tmpRoot);
    const nativePath = path.join(__dirname, '..', 'orchestrator', 'native-cli-ssh.js');
    const script = `
      const { createNativeCli } = require(${JSON.stringify(nativePath)});
      const cli = createNativeCli({ pty: null, keyFile: ${JSON.stringify(path.join(dir, 'k'))},
        loadConfig: () => ({ host: 'vps2.example', port: 22, knownHosts: ${JSON.stringify(path.join(dir, 'kh'))} }) });
      cli.call('upload', { projectId: 'p1', name: 'proj', fileName: 'a.txt', bytes: [...Buffer.from('附件内容')] })
        .then((r) => console.log('OK ' + r), (e) => { console.log('ERR ' + e.message); process.exit(1); });`;
    const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, AGENTDESK_SSH: fake, TMPDIR: tmpRoot } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /OK \/uploads\/a\.txt/);
    const seen = JSON.parse(fs.readFileSync(path.join(dir, 'seen.json'), 'utf8'));
    assert.deepEqual(seen, { file: true, size: String(Buffer.byteLength('附件内容')), got: '附件内容' });
    assert.deepEqual(fs.readdirSync(tmpRoot), [], 'temporary copy removed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
