// Wrap-up the lead does itself (2026-12-03, Mac test e8ceede7): the plan's 「组长写记录」 became a codex implement step
// that ran after the planned acceptance with nobody checking it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const Store = require('../orchestrator/store');
const { Scheduler } = require('../orchestrator/scheduler');

async function repository(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-wrapup-'));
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

function schedulerFor(t, dir, mirror, adapter, acceptance = { mode: 'auto' }) {
  const scheduler = new Scheduler({
    config: {
      stateDir: dir, quota: false, acceptance,
      adapters: Object.fromEntries(['codex', 'claude', 'grok'].map((name) => [name, { bin: name, env: {} }])),
      workspaces: { mac: { repository: mirror } },
    },
    store: new Store(':memory:'),
    files: { endpoint: {} },
    adapter,
  });
  t.after(() => scheduler.store.close());
  return scheduler;
}

const accept = '```json\n' + JSON.stringify({ verdict: 'accept', summary: 'ok', findings: [] }) + '\n```';

test('the lead plans wrap-up as leadWrapUp, not as a member step, and the plan shows it', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const prompts = [];
  const scheduler = schedulerFor(t, dir, mirror, async ({ prompt }) => {
    prompts.push(prompt);
    return { output: JSON.stringify({ summary: '改代码，组长收尾', leadWrapUp: ['在 Mac 桌面写验收记录（fileIntent={action:"write",target:{root:"desktop",path:"记录.txt"}}）', '', 7],
      steps: [{ id: 'fix', capability: 'implement', prompt: 'fix it', dependsOn: [] }] }) };
  }, { mode: 'off' });
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: '修 bug，收尾组长自己在 Mac 上写记录' }, true);
  task.groupPlan.base = head;
  await scheduler.run(task, new AbortController().signal);
  assert.match(prompts[0], /leadWrapUp/);
  const round = task.groupPlan.rounds.at(-1);
  assert.deepEqual(round.leadWrapUp, ['在 Mac 桌面写验收记录']);
  assert.match(round.summary, /组长收尾：在 Mac 桌面写验收记录/);
  assert.deepEqual(round.steps.map((step) => step.role), ['codex']);
  scheduler.approveRound(task, round);
  assert.deepEqual(task.leadWrapUp, ['在 Mac 桌面写验收记录']);
  assert.equal(scheduler.acceptanceRequired(task), true, 'acceptance runs for the wrap-up even when acceptance is off');
});

test('leadFinishes off keeps the old planning: no wrap-up rule, leadWrapUp ignored', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const prompts = [];
  const scheduler = schedulerFor(t, dir, mirror, async ({ prompt }) => {
    prompts.push(prompt);
    return { output: JSON.stringify({ summary: 's', leadWrapUp: ['x'], steps: [{ id: 'fix', capability: 'implement', prompt: 'fix it' }] }) };
  }, { mode: 'off', leadFinishes: false });
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'p' }, true);
  task.groupPlan.base = head;
  await scheduler.run(task, new AbortController().signal);
  assert.doesNotMatch(prompts[0], /leadWrapUp/);
  assert.equal(task.groupPlan.rounds.at(-1).leadWrapUp, undefined);
});

test('the final acceptance is told to do the wrap-up itself', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const calls = [];
  const scheduler = schedulerFor(t, dir, mirror, async ({ name, prompt, cwd }) => {
    calls.push({ name, prompt });
    if (name === 'claude') return { output: accept };
    await fs.writeFile(path.join(cwd, 'README.md'), 'changed\n');
    return { output: 'edited' };
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'change it' });
  task.base = head;
  task.leadWrapUp = ['在 Mac 桌面写验收记录'];
  task.planRaw = JSON.stringify([{ id: 'edit', capability: 'implement', prompt: 'edit', dependsOn: [] }]);
  await scheduler.run(task, new AbortController().signal);
  const acceptance = calls.find((call) => call.name === 'claude');
  assert.match(acceptance.prompt, /leaves this wrap-up to you, the lead[\s\S]*- 在 Mac 桌面写验收记录/);
  assert.doesNotMatch(calls.find((call) => call.name === 'codex').prompt, /在 Mac 桌面写验收记录/);
  assert.equal(task.acceptance.stepId, 'accept-1');
});

test('a planned accept step that other steps ran after is not the final word: the lead accepts again at the end', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const calls = [];
  const scheduler = schedulerFor(t, dir, mirror, async ({ name, cwd }) => {
    calls.push(name);
    if (name === 'claude') return { output: accept };
    await fs.appendFile(path.join(cwd, 'README.md'), 'more\n');
    return { output: 'edited' };
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'change it, then write the record' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'edit', capability: 'implement', prompt: 'edit', dependsOn: [] },
    { id: 'lead-accept', capability: 'accept', prompt: 'accept', dependsOn: ['edit'] },
    { id: 'record', capability: 'implement', prompt: 'write the record', dependsOn: ['lead-accept'] },
  ]);
  await scheduler.run(task, new AbortController().signal);
  assert.deepEqual(calls, ['codex', 'claude', 'codex', 'claude']);
  assert.equal(task.acceptance.stepId, 'accept-1');
  assert.equal(task.acceptance.verdict, 'accept');
});
