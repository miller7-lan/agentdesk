const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
// The fake CLIs start `sleep` and rely on Unix process groups; the orchestrator runs on Linux.
const unixOnly = { skip: process.platform === 'win32' && 'needs sleep and Unix process groups' };

// Claude Code -p moves a Bash call past 120 s to the background and, after its final answer, keeps running until
// that command ends (seen with a `find` over a slow home mount). The step must end with the answer, not wait.
test('a Claude step ends after its final answer even while a background command still runs', unixOnly, async (t) => {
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

// Antigravity (a template CLI) answered, then waited on a hung background command (2026-12-03 00:58).
test('an Antigravity step ends after its result event even while a background command still runs', unixOnly, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-finish-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fake-agy.js');
  await fs.writeFile(bin, `#!${process.execPath}
require('node:child_process').spawn('sleep', ['60'], { stdio: 'inherit' });
console.log(JSON.stringify({ event: 'result', result: { response: 'done it', conversation_id: 'c1' } }));
`, { mode: 0o755 });
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (file, args, options) => spawn(process.execPath, [file, ...args], options));
  const { runAdapter } = require('../orchestrator/adapters');
  const template = { prompt: 'arg', output: 'jsonl', session: 'field', args: ['-p', '{prompt}'], outputField: 'result.response',
    sessionField: 'result.conversation_id', errorField: 'result.error' };
  const started = Date.now();
  const { output } = await runAdapter({ name: 'antigravity', config: { bin, template, env: { PATH: process.env.PATH } }, cwd: dir, prompt: 'p',
    readonly: true, timeout: 30000, signal: new AbortController().signal, log: path.join(dir, 'a.log'), onSession() {} });
  assert.equal(output, 'done it');
  assert.ok(Date.now() - started < 15000, 'took ' + (Date.now() - started) + ' ms');
});

// 2026-12-03 01:03: Antigravity was stopped before its answer; its conversation id was only read from the result,
// so the resume started a new conversation and read every file again.
test('the Antigravity conversation id is taken from its init event', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-finish-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fake-agy.js');
  await fs.writeFile(bin, `#!${process.execPath}
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-early', init: {} }));
setTimeout(() => {}, 60000);
`, { mode: 0o755 });
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (file, args, options) => spawn(process.execPath, [file, ...args], options));
  const { runAdapter } = require('../orchestrator/adapters');
  const template = { prompt: 'arg', output: 'jsonl', session: 'field', args: ['-p', '{prompt}'], outputField: 'result.response',
    sessionField: 'result.conversation_id', errorField: 'result.error' };
  const controller = new AbortController();
  const sessions = [];
  const run = runAdapter({ name: 'antigravity', config: { bin, template, env: { PATH: process.env.PATH } }, cwd: dir, prompt: 'p',
    readonly: true, timeout: 30000, signal: controller.signal, log: path.join(dir, 'a.log'),
    onSession(id) { sessions.push(id); controller.abort(new Error('steered')); } });
  await run.catch(() => {});
  assert.deepEqual(sessions, ['conv-early']);
});
