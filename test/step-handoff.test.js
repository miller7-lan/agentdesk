const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildHandoff, changedPaths } = require('../orchestrator/step-handoff');
const { Scheduler, publicTask } = require('../orchestrator/scheduler');
const Store = require('../orchestrator/store');

const adapters = (...names) => Object.fromEntries(names.map((name) => [name, { bin: name, env: {} }]));
const codexLog = [
  'stdout ' + JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'command_execution', command: 'npm test', exit_code: 1, status: 'failed', aggregated_output: 'FAIL add.test.js\nexpected 3 got 4' } }),
  'stdout ' + JSON.stringify({ type: 'item.completed', item: { id: '2', type: 'file_change', changes: [{ path: 'src/add.js', kind: 'update' }] } }),
  'stdout ' + JSON.stringify({ type: 'item.completed', item: { id: '3', type: 'agent_message', text: 'Fixed add(); still need to update the README. token=sk-abcdefghijklmnop' } }),
  'stderr usage limit reached',
].join('\n') + '\n';

test('hand-off note lists commands, edits, tree changes and last words, redacted and bounded', () => {
  const { record, note } = buildHandoff({ from: 'codex', to: 'antigravity', reason: 'quota', log: codexLog,
    porcelain: ' M src/add.js\0?? src/new.js\0', write: true });
  assert.equal(record.from, 'codex');
  assert.deepEqual(record.files.sort(), ['src/add.js', 'src/new.js']);
  assert.match(note, /stopped because its quota ran out/);
  assert.match(note, /Do NOT start over/);
  assert.match(note, /npm test → failed \(exit 1\)/);
  assert.match(note, /expected 3 got 4/);
  assert.match(note, /still need to update the README/);
  assert.doesNotMatch(note, /sk-abcdefghijklmnop/);
  assert.match(note, /the files win/);
  const long = buildHandoff({ from: 'codex', to: 'grok', reason: 'auth', log: codexLog.repeat(200), porcelain: '', write: false });
  assert.ok(long.note.length <= 6000);
  assert.match(long.note, /login expired/);
  assert.deepEqual(changedPaths(''), []);
});

test('a write step that runs out of quota hands its working tree and log to the next CLI', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  const sh = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo });
  sh('init', '-q'); sh('add', '.'); sh('commit', '-qm', 'base');
  const store = new Store(':memory:');
  t.after(() => store.close());
  const prompts = [];
  const adapter = async ({ name, prompt, log }) => {
    prompts.push({ name, prompt });
    if (name === 'codex') {
      await fs.mkdir(path.dirname(log), { recursive: true });
      await fs.appendFile(log, codexLog);
      await fs.writeFile(path.join(repo, 'src', 'add.js'), 'module.exports = (a, b) => a + b;\n');
      throw new Error('cli_quota_exhausted: usage limit reached');
    }
    return { output: 'done', usage: {} };
  };
  const config = { workspaces: {}, adapters: adapters('codex', 'claude', 'grok', 'antigravity'), stateDir: dir };
  const scheduler = new Scheduler({ config, store, files: {}, adapter });
  const task = { id: 'task-1', steps: [] };
  const step = { id: 'impl', role: 'codex', capability: 'implement', write: true, dependsOn: [] };
  // Queued Codex steps of the same task move off Codex at once (2026-12-03); one the lead named stays and waits.
  const later = { id: 'later', role: 'codex', capability: 'implement', write: true, dependsOn: ['impl'], state: 'queued' };
  const named = { id: 'named', role: 'codex', capability: 'implement', write: true, dependsOn: ['impl'], state: 'queued', named: true };
  task.steps.push(step, later, named);
  const { output } = await scheduler.execute(task, step, repo, new AbortController().signal, 'Fix add()');
  assert.equal(later.role, 'antigravity');
  assert.deepEqual(later.memberChanges, [{ from: 'codex', to: 'antigravity', reason: 'quota' }]);
  assert.equal(named.role, 'codex');
  assert.deepEqual(step.memberChanges, [{ from: 'codex', to: 'antigravity', reason: 'quota' }]);
  assert.equal(output, 'done');
  assert.deepEqual(prompts.map((item) => item.name), ['codex', 'antigravity']);
  assert.doesNotMatch(prompts[0].prompt, /Hand-off/);
  assert.match(prompts[1].prompt, /^Fix add\(\)/);
  assert.match(prompts[1].prompt, /Another member \(codex\)/);
  assert.match(prompts[1].prompt, /Changed paths: src\/add\.js/);
  assert.equal(step.handoffs.length, 1);
  assert.deepEqual(step.handoffs[0].files, ['src/add.js']);
  assert.deepEqual(publicTask(task).steps[0].handoffs.map(({ from, to, reason, fileCount }) => ({ from, to, reason, fileCount })),
    [{ from: 'codex', to: 'antigravity', reason: 'quota', fileCount: 1 }]);
});
