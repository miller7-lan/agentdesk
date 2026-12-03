const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

// Claude Code -p moves a Bash call past 120 s to the background and, after its final answer, keeps running until
// that command ends (seen with a `find` over a slow home mount). The step must end with the answer, not wait.
test('a Claude step ends after its final answer even while a background command still runs', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-finish-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fake-claude.js');
  await fs.writeFile(bin, `#!${process.execPath}
require('node:child_process').spawn('sleep', ['60'], { stdio: 'inherit' });
console.log(JSON.stringify({ type: 'result', result: 'plan ready', session_id: 's' }));
`, { mode: 0o755 });
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (file, args, options) => spawn(process.execPath, [file, ...args], options));
  const { runAdapter } = require('../orchestrator/adapters');
  const started = Date.now();
  const { output } = await runAdapter({ name: 'claude', config: { bin, env: { PATH: process.env.PATH } }, cwd: dir, prompt: 'p',
    readonly: true, timeout: 30000, signal: new AbortController().signal, log: path.join(dir, 'c.log'), onSession() {} });
  assert.equal(output, 'plan ready');
  assert.ok(Date.now() - started < 15000, 'took ' + (Date.now() - started) + ' ms');
});
