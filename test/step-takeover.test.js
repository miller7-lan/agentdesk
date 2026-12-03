// 派遣单聊「终端」(2026-12-03): the person takes a running group step over in the member's own CLI and hands it back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const Store = require('../orchestrator/store');
const { Scheduler } = require('../orchestrator/scheduler');
const { RemoteFiles } = require('../orchestrator/windows');
const { interactiveLaunch } = require('../orchestrator/adapters');

async function repository(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-takeover-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'workspace');
  await fs.mkdir(workspace);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(workspace, 'init', '-q');
  await fs.writeFile(path.join(workspace, 'README.md'), 'base\n');
  git(workspace, 'add', '.');
  git(workspace, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-qm', 'base');
  const head = git(workspace, 'rev-parse', 'HEAD');
  git(dir, 'clone', '-q', '--bare', workspace, path.join(dir, 'mirror.git'));
  return { dir, head, mirror: path.join(dir, 'mirror.git') };
}

const until = async (check) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 10)); assert.ok(check()); };

// The orchestrator runs on VPS2 (Linux): process groups and signals as there.
test('take a running step over, open its CLI, hand it back: the step continues in the same session', { timeout: 10000, skip: process.platform === 'win32' }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  const calls = [];
  const started = Promise.withResolvers();
  const scheduler = new Scheduler({
    config: { stateDir: dir, quota: false, handoverLimit: 0, acceptance: { mode: 'off' },
      adapters: Object.fromEntries(['codex', 'claude', 'grok'].map((name) => [name, { bin: '/usr/bin/' + name, env: { HOME: '/h/' + name } }])),
      workspaces: { mac: { repository: mirror, sshBridge: 'mac' } } },
    store: new Store(':memory:'), files: new RemoteFiles({}),
    adapter: async ({ name, prompt, session, signal, onSession }) => {
      calls.push({ name, prompt, session });
      if (calls.length === 1) {
        onSession('grok-session');
        await new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); started.resolve(); });
      }
      return { output: 'finished after the person' };
    },
  });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'look' });
  task.base = head;
  task.planRaw = JSON.stringify([{ id: 'look', capability: 'scout', role: 'grok', prompt: 'look around', dependsOn: [] }]);
  const run = scheduler.run(task, new AbortController().signal);
  await started.promise;
  const control = (body, route = 'ssh:mac') => scheduler.control({ task_id: task.id, kind: 'task.status', body }, route);

  assert.throws(() => control({ operation: 'takeover_step', stepId: 'look' }, 'ssh:windows'), /unknown_task|task_access_denied/);
  assert.throws(() => control({ operation: 'takeover_launch', stepId: 'look', device: 'mac' }), /unsupported_operation/, 'only the admin socket asks for the launch');
  const status = control({ operation: 'takeover_step', stepId: 'look' });
  assert.equal(status.steps[0].takeover.state, 'stopping');
  await until(() => task.steps[0].takeover?.state === 'active');
  assert.equal(task.steps[0].state, 'running', 'the step waits for the person, it does not end');

  assert.throws(() => control({ operation: 'takeover_launch', stepId: 'look', device: 'windows' }, 'admin'), /task_access_denied/);
  const launch = control({ operation: 'takeover_launch', stepId: 'look', device: 'mac' }, 'admin');
  assert.equal(launch.command, '/usr/bin/grok');
  assert.deepEqual(launch.args.slice(0, 3), ['--no-auto-update', '--resume', 'grok-session']);
  assert.ok(!launch.args.includes('-p') && !launch.args.includes('--prompt'), 'interactive, not a print run');
  assert.equal(launch.env.HOME, '/h/grok');
  assert.equal(calls.length, 1, 'nothing runs while the person has it');

  // The terminal's CLI (here a stand-in) is ended before the step's own run resumes the conversation.
  const terminal = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  await fs.mkdir(path.join(dir, 'takeovers'), { recursive: true });
  await fs.writeFile(path.join(dir, 'takeovers', task.id + '~look.pid'), String(terminal.pid));
  const ended = new Promise((resolve) => terminal.on('exit', () => resolve(calls.length)));
  control({ operation: 'handback_step', stepId: 'look', reply: '我改好了 README' });
  assert.equal(await ended, 1, 'the terminal ended before the step ran on');
  await run;
  assert.equal(task.state, 'completed');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].session, 'grok-session');
  assert.match(calls[1].prompt, /handed it back/);
  assert.match(calls[1].prompt, /我改好了 README/);
  assert.equal(task.steps[0].guidance.at(-1).kind, 'handback');
  assert.equal(task.steps[0].guidance.at(-1).note, '我改好了 README');
  assert.equal(task.steps[0].takeover, undefined);
  assert.throws(() => control({ operation: 'handback_step', stepId: 'look' }), /step_not_taken_over/);
  for (const detail of ['look:taken_over', 'look:takeover_active', 'look:handed_back']) {
    assert.ok(scheduler.store.events(task.id).some((event) => event.detail === detail), detail);
  }
});

test('the interactive launch of each member resumes its conversation in its own screen', () => {
  const base = { cwd: '/w', session: 'S', readonly: false };
  const codex = interactiveLaunch({ ...base, name: 'codex', config: { bin: 'codex', env: { HOME: '/h' } }, model: 'gpt-5', readonly: true });
  assert.deepEqual(codex.args.slice(-2), ['resume', 'S']);
  assert.ok(codex.args.includes('sandbox_mode="read-only"'));
  assert.ok(codex.args.includes('model="gpt-5"'));
  assert.equal(codex.codexTrust, '/w');
  const claude = interactiveLaunch({ ...base, name: 'claude', config: { bin: 'claude', env: {} }, readPaths: ['/home/x'] });
  assert.deepEqual(claude.args.slice(0, 4), ['--resume', 'S', '--permission-mode', 'acceptEdits']);
  assert.ok(claude.args.includes('/home/x'));
  const agy = interactiveLaunch({ ...base, name: 'antigravity', config: { bin: 'agy', env: {}, template: {
    resumeArgs: ['--conversation', '{session}'], writeArgs: ['--mode', 'accept-edits'], readonlyArgs: ['--mode', 'plan'], args: ['-p', '{prompt}'] } } });
  assert.deepEqual(agy.args, ['--conversation', 'S', '--mode', 'accept-edits']);
  assert.throws(() => interactiveLaunch({ ...base, session: undefined, name: 'claude', config: { bin: 'c', env: {} } }), /takeover_no_session/);
});

test('the takeover terminal trusts the step folder in Codex config only while it runs', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-trust-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, '.codex'));
  const file = path.join(home, '.codex', 'config.toml');
  await fs.writeFile(file, '[tui]\nscreen_reader_detection_done = true\n');
  const { trustCodexFolder } = require('../orchestrator/agentdesk-cli');
  const untrust = trustCodexFolder(home, '/var/w/task/step');
  assert.match(await fs.readFile(file, 'utf8'), /\[projects\."\/var\/w\/task\/step"\]\ntrust_level = "trusted"/);
  untrust();
  assert.equal(await fs.readFile(file, 'utf8'), '[tui]\nscreen_reader_detection_done = true\n');
});
