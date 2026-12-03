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

const adapters = (...names) => Object.fromEntries(names.map((name) => [name, { bin: name, env: {} }]));

async function folder(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-escalation-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function repository(t) {
  const dir = await folder(t);
  const workspace = path.join(dir, 'workspace');
  const mirror = path.join(dir, 'mirror.git');
  await fs.mkdir(workspace);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(workspace, 'init');
  await fs.writeFile(path.join(workspace, 'README.md'), 'base\n');
  git(workspace, 'add', '.');
  git(workspace, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'base');
  const head = git(workspace, 'rev-parse', 'HEAD');
  git(dir, 'clone', '--bare', workspace, mirror);
  return { dir, head, mirror };
}

function verdict(value, summary = value) {
  return '```json\n' + JSON.stringify({ verdict: value, summary, findings: [] }) + '\n```';
}

function decision(value, extra = {}) {
  return '```json\n' + JSON.stringify({ decision: value, reason: value + ' reason', instructions: 'do the next thing', steps: [], ...extra }) + '\n```';
}

function schedulerFor(dir, mirror, adapter, config = {}) {
  return new Scheduler({
    config: {
      stateDir: dir, quota: false, handoverLimit: 0,   // these tests cover the lead's part, after the automatic handovers
      adapters: adapters('codex', 'claude', 'grok', 'gemini'),
      workspaces: { mac: { repository: mirror } },
      ...config,
    },
    store: new Store(':memory:'),
    files: new RemoteFiles({}),
    adapter,
  });
}

function readOnlyTask(scheduler, head, prompt = 'inspect the fixture') {
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt, command: 'smoke' });
  task.base = head;
  task.planRaw = JSON.stringify([{ id: 'look', capability: 'scout', prompt: 'look around', dependsOn: [] }]);
  return task;
}

test('two consecutive test failures trigger one triage and a retry can complete the task', async (t) => {
  const { dir, head, mirror } = await repository(t);
  let tests = 0;
  let triagePrompts = 0;
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt }) => {
    if (name === 'claude') {
      assert.match(prompt, /Diagnose this escalation/);
      assert.match(prompt, /Brief \(summaries only/);
      triagePrompts += 1;
      return { output: decision('retry') };
    }
    return { output: 'looked around' };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  scheduler.files.endpoint.request = async () => ({ code: ++tests === 3 ? 0 : 1, stdout: tests === 3 ? 'ok' : 'FAIL', stderr: '' });

  const task = readOnlyTask(scheduler, head);
  await scheduler.run(task, new AbortController().signal);

  assert.equal(task.state, 'completed');
  assert.equal(task.testFailures, 0);
  assert.equal(task.triageRounds, 1);
  assert.equal(triagePrompts, 1);
  assert.equal(tests, 3);
  assert.equal(task.steps.filter((step) => step.capability === 'triage').length, 1);
  assert.equal(task.metrics.accepted, true);
  assert.equal(task.metrics.firstPass, false);    // the retry after triage is not a first pass
  assert.equal(task.metrics.triageRounds, 1);
  assert.equal(task.metrics.roleCalls.gemini, 1);
  assert.equal(task.metrics.roleCalls.claude, 1);
  assert.ok(task.metrics.durationMs >= 0);
  const events = scheduler.store.events(task.id).map((event) => event.detail);
  assert.equal(events.filter((detail) => detail === 'triage_started').length, 1);
  assert.ok(events.includes('triage_decision:retry'));
  assert.ok(events.includes('test_failed:2'));
});

test('a review conflict asks the lead once and its rework replaces the writer patch', async (t) => {
  const { dir, head, mirror } = await repository(t);
  let triageCalls = 0;
  const prompts = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt, cwd }) => {
    if (name === 'claude') {
      triageCalls += 1;
      return { output: decision('rework', { steps: [{ capability: 'implement', prompt: 'Address the conflicting review feedback' }] }) };
    }
    if (name === 'codex') {
      await fs.writeFile(path.join(cwd, 'README.md'), prompt.includes('conflicting review feedback') ? 'version two\n' : 'version one\n');
      return { output: 'edited' };
    }
    prompts.push([name, prompt]);
    return { output: prompt.includes('review one') ? verdict('pass', 'looks fine') : verdict('rework', 'needs another pass') };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());

  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'change the fixture' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'edit', capability: 'implement', prompt: 'edit the fixture', dependsOn: [] },
    { id: 'review-one', capability: 'review', role: 'grok', prompt: 'review one', dependsOn: ['edit'] },
    { id: 'review-two', capability: 'review', role: 'gemini', prompt: 'review two', dependsOn: ['edit'] },
  ]);
  await scheduler.run(task, new AbortController().signal);

  assert.equal(triageCalls, 1);
  assert.equal(task.reviewConflicts, 1);
  assert.equal(task.triageRounds, 1);
  assert.equal(task.reworkRounds, 1);
  assert.equal(task.state, 'queued');
  assert.equal(task.detail, 'triage_rework');
  assert.equal(task.stage, 'reworking');
  assert.equal(task.escalation.decision.decision, 'rework');
  assert.equal(task.acceptance, undefined);
  const events = scheduler.store.events(task.id).map((event) => event.detail);
  assert.equal(events.filter((detail) => detail === 'review_conflict').length, 1);
  assert.equal(events.filter((detail) => detail === 'triage_started').length, 1);

  await scheduler.run(task, new AbortController().signal);
  const edit = task.steps.find((step) => step.id === 'edit');
  const fix = task.steps.find((step) => step.id === 'fix-1');
  assert.equal(fix.state, 'completed');
  assert.equal(fix.capability, 'implement');
  assert.equal(fix.reworkOf, 'edit');
  assert.equal(edit.supersededBy, 'fix-1');
  assert.equal(task.state, 'needs_review');
  assert.equal(task.detail, 'patches_ready');
  assert.equal(task.steps.filter((step) => step.capability === 'accept').length, 0);
});

test('accept_with_risk keeps the result for a person and allows apply', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const scheduler = schedulerFor(dir, mirror, async ({ name }) => ({
    output: name === 'claude' ? decision('accept_with_risk') : 'looked around',
  }), { acceptance: { mode: 'auto' } });
  t.after(() => scheduler.store.close());
  scheduler.files.endpoint.request = async () => ({ code: 1, stdout: 'FAIL', stderr: '' });

  const task = readOnlyTask(scheduler, head);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'needs_review');
  assert.equal(task.detail, 'accepted_with_risk');
  assert.equal(task.acceptance.verdict, 'accept_with_risk');
  assert.equal(task.testFailures, 2);
  assert.equal(task.steps.filter((step) => step.capability === 'triage').length, 1);
});

test('a fail decision stops the task', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const scheduler = schedulerFor(dir, mirror, async ({ name }) => ({
    output: name === 'claude' ? decision('fail') : 'looked around',
  }), { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  scheduler.files.endpoint.request = async () => ({ code: 1, stdout: 'FAIL', stderr: '' });

  const task = readOnlyTask(scheduler, head);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'failed');
  assert.equal(task.detail, 'rejected_by_lead');
  assert.equal(task.triageRounds, 1);
});

test('a malformed triage reply is not treated as an instruction to retry', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const scheduler = schedulerFor(dir, mirror, async ({ name }) => ({
    output: name === 'claude' ? 'I think you should probably try again.' : 'looked around',
  }), { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  scheduler.files.endpoint.request = async () => ({ code: 1, stdout: 'FAIL', stderr: '' });

  const task = readOnlyTask(scheduler, head);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'needs_review');
  assert.equal(task.detail, 'triage_unparseable');
  assert.equal(task.escalation.decision.decision, 'unknown');
});

test('a blocked Claude makes triage wait instead of handing the decision to Codex', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const calls = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name }) => {
    calls.push(name);
    return { output: name === 'claude' ? decision('fail') : 'looked around' };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  scheduler.files.endpoint.request = async () => ({ code: 1, stdout: 'FAIL', stderr: '' });
  const task = readOnlyTask(scheduler, head);
  scheduler.router.block('claude', 'quota', 60_000);
  await scheduler.run(task, new AbortController().signal);

  assert.equal(task.state, 'triaging');
  assert.equal(task.detail, 'triage_unavailable:quota');
  assert.equal(task.waitingFor, 'triage');
  assert.equal(task.waitingReason, 'quota');
  assert.ok(task.notBefore > Date.now());
  assert.deepEqual(calls, ['gemini']);
  assert.ok(scheduler.store.events(task.id).some((event) => event.detail === 'triage_unavailable:quota'));

  scheduler.router.blocked.clear();
  task.notBefore = Date.now() - 1;
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'failed');
  assert.equal(task.detail, 'rejected_by_lead');
  assert.deepEqual(calls, ['gemini', 'claude']);
});

test('one stage cannot start more than two triage rounds', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const scheduler = schedulerFor(dir, mirror, async () => ({ output: 'x' }), { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  const task = readOnlyTask(scheduler, head);
  task.escalation = { reason: 'test_failures', active: true };
  assert.equal(scheduler.beginTriage(task, 'test_failures'), false);
  assert.equal(task.state, 'queued');
  task.escalation = { reason: 'test_failures', active: false };
  task.triageRounds = 2;
  assert.equal(scheduler.beginTriage(task, 'test_failures'), false);
  assert.equal(task.state, 'needs_review');
  assert.equal(task.detail, 'triage_limit');
});

test('a triage interrupted before its decision is recovered and processed after restart', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const id = randomUUID();
  const task = {
    id, workspace: 'mac', owner: 'local', project: 'agentdesk', prompt: 'inspect', base: head,
    state: 'triaging', detail: 'triage_started', stage: 'triaging',
    testFailures: 2, lastTestFailure: 'windows_test_failed', triageRounds: 0,
    escalation: { reason: 'test_failures', applied: false, active: true, requestedAt: new Date().toISOString(), stepId: 'triage-1' },
    steps: [
      { id: 'look', role: 'gemini', capability: 'scout', write: false, state: 'completed', attempts: 1,
        dependsOn: [], prompt: 'look', output: 'seen' },
      { id: 'triage-1', role: 'claude', capability: 'triage', write: false, usesBrief: true, state: 'queued',
        attempts: 0, dependsOn: [], prompt: 'Diagnose this escalation and choose exactly one next action.' },
    ],
  };
  store.saveTask(task, { state: 'triaging', detail: 'triage_started' });
  const scheduler = new Scheduler({
    config: {
      stateDir: dir, quota: false, acceptance: { mode: 'off' },
      adapters: adapters('codex', 'claude', 'grok', 'gemini'),
      workspaces: { mac: { repository: mirror } },
    },
    store, files: { endpoint: {} },
    adapter: async ({ name }) => ({ output: name === 'claude' ? decision('fail') : 'x' }),
  });
  const restored = scheduler.tasks.get(id);
  assert.equal(restored.state, 'queued');
  assert.equal(restored.detail, 'recovered');
  await scheduler.run(restored, new AbortController().signal);
  assert.equal(restored.state, 'failed');
  assert.equal(restored.detail, 'rejected_by_lead');
  assert.equal(restored.triageRounds, 1);
  assert.equal(restored.steps.filter((step) => step.capability === 'triage').length, 1);
});

test('a risk acceptance permits a manual apply', async (t) => {
  const { dir, head, mirror } = await repository(t);
  let patch;
  const scheduler = schedulerFor(dir, mirror, async () => ({ output: 'x' }), { acceptance: { mode: 'auto' } });
  t.after(() => scheduler.store.close());
  scheduler.files.patch = async (...args) => { patch = args[4]; return { applied: true }; };
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'change' });
  task.base = head;
  task.state = 'needs_review';
  task.detail = 'accepted_with_risk';
  task.stage = 'accepted';
  task.acceptance = { verdict: 'accept_with_risk', round: 1, stepId: 'triage-1', summary: 'tests fail', findings: [], at: new Date().toISOString() };
  task.steps = [{
    id: 'edit', role: 'codex', capability: 'implement', write: true, state: 'completed', attempts: 1,
    dependsOn: [], prompt: 'edit', paths: ['README.md'],
  }];
  const patchDir = path.join(dir, 'worktrees', task.id);
  await fs.mkdir(patchDir, { recursive: true });
  await fs.writeFile(path.join(patchDir, 'edit.patch'), 'diff --git a/README.md b/README.md\n');

  const applied = await scheduler.apply(task);
  assert.equal(applied.state, 'completed');
  assert.match(String(patch), /diff --git/);
});

test('a test failure after apply triages but never rewrites already applied patches', async (t) => {
  const { dir, head, mirror } = await repository(t);
  let patchApplied = false;
  const scheduler = schedulerFor(dir, mirror, async ({ name }) => {
    if (name === 'claude') return { output: decision('rework', { steps: [{ capability: 'implement', prompt: 'rewrite' }] }) };
    throw new Error('unexpected_implementer_call');
  }, { acceptance: { mode: 'auto' } });
  t.after(() => scheduler.store.close());
  scheduler.files.patch = async () => { patchApplied = true; return { applied: true }; };
  scheduler.files.endpoint.request = async () => ({ code: 1, stdout: 'FAIL', stderr: '' });

  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'change', command: 'smoke' });
  task.base = head;
  task.state = 'needs_review';
  task.detail = 'patches_ready';
  task.stage = 'accepted';
  task.acceptance = { verdict: 'accept', round: 1, stepId: 'accept-1', summary: 'ok', findings: [], at: new Date().toISOString() };
  task.steps = [{
    id: 'edit', role: 'codex', capability: 'implement', write: true, state: 'completed', attempts: 1,
    dependsOn: [], prompt: 'edit', paths: ['README.md'],
  }];
  const patchDir = path.join(dir, 'worktrees', task.id);
  await fs.mkdir(patchDir, { recursive: true });
  await fs.writeFile(path.join(patchDir, 'edit.patch'), 'diff --git a/README.md b/README.md\n');

  const result = await scheduler.apply(task);
  assert.equal(patchApplied, true);
  assert.equal(result.state, 'queued');
  assert.equal(result.detail, 'triage_pending');
  assert.equal(task.pendingTriage.reason, 'test_failures');
  assert.equal(task.pendingTriage.applied, true);

  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'needs_review');
  assert.equal(task.detail, 'rework_after_apply');
  assert.equal(task.triageRounds, 1);
  assert.equal(task.steps.filter((step) => step.id.startsWith('fix-')).length, 0);
  assert.equal(task.steps.find((step) => step.id === 'edit').supersededBy, undefined);
});
function failingScoutTask(scheduler, head, extra = []) {
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'inspect the fixture' });
  task.base = head;
  task.planRaw = JSON.stringify([{ id: 'look', capability: 'scout', prompt: 'look around', dependsOn: [] }, ...extra]);
  return task;
}

test('a failed step goes back to the lead, who reassigns it to another member', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const calls = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt }) => {
    calls.push(name);
    if (name === 'claude') {
      assert.match(prompt, /step_failed/);
      return { output: decision('retry', { executor: 'grok' }) };
    }
    if (name === 'gemini') throw new Error('cli_exit_1');
    return { output: 'looked around' };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());

  const task = failingScoutTask(scheduler, head);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'queued');
  assert.equal(task.detail, 'triage_retry');
  assert.equal(task.reassignRounds, 1);
  assert.equal(task.triageRounds || 0, 0);   // reassignments do not use up the test and review triage rounds
  const look = task.steps.find((step) => step.id === 'look');
  assert.equal(look.role, 'grok');
  assert.deepEqual(look.failedRoles, ['gemini']);

  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'completed');
  const events = scheduler.store.events(task.id).map((event) => event.detail);
  assert.ok(events.includes('step_failed:look:gemini'));
  assert.ok(events.includes('reassign_started:look:1/3'));
  assert.ok(events.includes('look:reassigned_by_lead:gemini->grok'));
});

test('each step is handed back to the lead at most three times, then the task fails', async (t) => {
  const { dir, head, mirror } = await repository(t);
  let leadCalls = 0;
  const scheduler = schedulerFor(dir, mirror, async ({ name }) => {
    if (name === 'claude') {
      leadCalls += 1;
      return { output: decision('retry') };
    }
    throw new Error('cli_exit_1');
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());

  const task = failingScoutTask(scheduler, head);
  for (let run = 0; run < 4; run += 1) {
    await scheduler.run(task, new AbortController().signal).catch((error) => scheduler.save(task, 'failed', error.message));
  }
  assert.equal(leadCalls, 3);
  assert.equal(task.steps.find((step) => step.id === 'look').reassigns, 3);
  // After the lead, the step waits for the person's pick in the failure dialog instead of failing the task.
  assert.equal(task.state, 'awaiting_approval');
  assert.equal(task.detail, 'handover_choice');
  assert.equal(task.steps.find((step) => step.id === 'look').state, 'waiting_choice');
  assert.ok(scheduler.store.events(task.id).some((event) => event.detail === 'reassign_limit:look'));
});

test('a lead rework replaces the failed step and its dependents wait for the replacement', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const prompts = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt }) => {
    if (name === 'claude') {
      return { output: decision('rework', { steps: [{ capability: 'scout', prompt: 'look somewhere else', executor: 'grok' }] }) };
    }
    prompts.push([name, prompt]);
    if (prompt.startsWith('look around')) throw new Error('cli_exit_1');
    return { output: 'done: ' + prompt.slice(0, 20) };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());

  const task = failingScoutTask(scheduler, head, [{ id: 'after', capability: 'scout', prompt: 'summarize findings', dependsOn: ['look'] }]);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.detail, 'triage_rework');
  const look = task.steps.find((step) => step.id === 'look');
  assert.equal(look.state, 'replaced');
  const fix = task.steps.find((step) => step.id === look.replacedBy);
  assert.equal(fix.role, 'grok');
  assert.deepEqual(task.steps.find((step) => step.id === 'after').dependsOn, [fix.id]);

  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'completed');
  assert.ok(prompts.some(([, prompt]) => prompt.startsWith('look somewhere else')));
  assert.ok(prompts.some(([, prompt]) => prompt.startsWith('summarize findings')));
});

test('each step has its own three reassignments, and the lead can switch model without switching member', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const seen = [];
  const config = adapters('codex', 'claude', 'grok', 'gemini');
  config.grok.profiles = { defaultModel: 'grok-fast', models: { 'grok-fast': {}, 'grok-heavy': {} } };
  let failFirst = 2;
  let failSecond = 2;
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt, model }) => {
    if (name === 'claude') return { output: decision('retry', { executor: 'grok', model: 'grok-heavy' }) };
    seen.push([prompt.slice(0, 12), name, model]);
    if (prompt.startsWith('first') && failFirst-- > 0) throw new Error('cli_exit_1');
    if (prompt.startsWith('second') && failSecond-- > 0) throw new Error('cli_exit_1');
    return { output: 'ok' };
  }, { acceptance: { mode: 'off' }, adapters: config });
  t.after(() => scheduler.store.close());

  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'two stages' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'one', capability: 'scout', prompt: 'first stage', dependsOn: [] },
    { id: 'two', capability: 'scout', prompt: 'second stage', dependsOn: ['one'] },
  ]);
  for (let run = 0; run < 6 && task.state !== 'completed'; run += 1) await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'completed');
  // Four handbacks in all, two per stage: more than three per task, within three per stage.
  assert.equal(task.reassignRounds, 4);
  assert.deepEqual(task.steps.filter((step) => ['one', 'two'].includes(step.id)).map((step) => step.reassigns), [2, 2]);
  const one = task.steps.find((step) => step.id === 'one');
  assert.equal(one.role, 'grok');
  assert.equal(one.model, 'grok-heavy');
  assert.deepEqual(one.history.map((entry) => entry.role), ['gemini', 'grok']);
  const events = scheduler.store.events(task.id).map((event) => event.detail);
  assert.ok(events.includes('one:reassigned_by_lead:gemini->grok/grok-heavy'));
  assert.ok(seen.some(([, name, model]) => name === 'grok' && model === 'grok-heavy'));
});

test('a task stops at its budget and waits for the person instead of failing or reassigning', async (t) => {
  const { dir, head, mirror } = await repository(t);
  let calls = 0;
  const scheduler = schedulerFor(dir, mirror, async ({ name }) => {
    calls += 1;
    if (name === 'claude') return { output: decision('retry') };
    return { output: 'looked', usage: { input_tokens: 600, output_tokens: 500, cached_input_tokens: 99999 } };
  }, { acceptance: { mode: 'off' }, taskBudget: { steps: 10, tokens: 2000 } });
  t.after(() => scheduler.store.close());

  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'three looks' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'one', capability: 'scout', prompt: 'first', dependsOn: [] },
    { id: 'two', capability: 'scout', prompt: 'second', dependsOn: ['one'] },
    { id: 'three', capability: 'scout', prompt: 'third', dependsOn: ['two'] },
  ]);
  scheduler.start(task);
  await new Promise((resolve) => { const wait = () => scheduler.running.has(task.id) ? setTimeout(wait, 20) : resolve(); wait(); });
  assert.equal(task.state, 'needs_review');
  assert.equal(task.detail, 'budget_exceeded:tokens');
  assert.equal(calls, 2);                                  // 2 × 1100 tokens passes 2000; cached reads do not count
  assert.equal(task.steps.find((step) => step.id === 'three').state, 'queued');
  assert.equal(task.budget.used.tokens, 2200);
  assert.equal(task.reassignRounds, undefined);
});

test('the person can rank the members of a capability; the order only ranks members the routes allow', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const used = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name }) => { used.push(name); return { output: 'ok' }; }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  assert.deepEqual(scheduler.router.routes.scout.filter((role) => scheduler.router.configured(role)), ['gemini', 'grok']);

  assert.throws(() => scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'x', routeOrder: { implement: ['claude'] } }), /invalid/);
  assert.throws(() => scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'x', routeOrder: { plan: ['codex'] } }), /invalid/);
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'look', routeOrder: { scout: ['grok', 'gemini'] } });
  task.base = head;
  task.planRaw = JSON.stringify([{ id: 'look', capability: 'scout', prompt: 'look around', dependsOn: [] }]);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'completed');
  assert.equal(task.steps[0].role, 'grok');      // the routes would have picked gemini first
  assert.deepEqual(used, ['grok']);
});

test('a step whose member is busy moves to an idle member of the same kind of work, unless that member was chosen', { timeout: 15000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  let release;
  const holding = new Promise((resolve) => { release = resolve; });
  t.after(release);
  const bothEntered = Promise.withResolvers();
  const used = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt }) => {
    used.push([prompt.slice(0, 6), name]);
    if (used.length === 2) bothEntered.resolve();
    if (prompt.startsWith('first')) await holding;     // gemini stays busy with the first step
    return { output: 'ok' };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());

  // Two independent scout steps: both prefer gemini; the second moves to grok instead of waiting.
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'two looks' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'one', capability: 'scout', prompt: 'first look', dependsOn: [] },
    { id: 'two', capability: 'scout', prompt: 'second look', dependsOn: [] },
  ]);
  const running = scheduler.run(task, new AbortController().signal);
  await bothEntered.promise;
  assert.deepEqual(used.map(([, name]) => name).sort(), ['gemini', 'grok']);
  release();
  await running;
  assert.equal(task.state, 'completed');
  assert.ok(scheduler.store.events(task.id).some((event) => event.detail === 'two:reassigned:gemini->grok:busy'));

  // A member the lead named is waited for.
  used.length = 0;
  let releaseNamed;
  const holdingNamed = new Promise((resolve) => { releaseNamed = resolve; });
  t.after(releaseNamed);
  const namedEntered = Promise.withResolvers();
  scheduler.adapter = async ({ name, prompt }) => {
    used.push([prompt.slice(0, 6), name]);
    if (prompt.startsWith('first')) {
      namedEntered.resolve();
      await holdingNamed;
    }
    return { output: 'ok' };
  };
  const named = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'named' });
  named.base = head;
  named.planRaw = JSON.stringify([
    { id: 'one', capability: 'scout', prompt: 'first look', dependsOn: [] },
    { id: 'two', capability: 'scout', role: 'gemini', prompt: 'second look', dependsOn: [] },
  ]);
  const second = scheduler.run(named, new AbortController().signal);
  await namedEntered.promise;
  assert.deepEqual(used.map(([, name]) => name), ['gemini']);   // the named step waits for gemini
  releaseNamed();
  await second;
  assert.deepEqual(used.map(([, name]) => name), ['gemini', 'gemini']);
});

test('the status says what a running step is doing and what a queued step waits for', { timeout: 15000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  let release;
  const holding = new Promise((resolve) => { release = resolve; });
  t.after(release);
  const entered = Promise.withResolvers();
  const waitingMember = Promise.withResolvers();
  const scheduler = schedulerFor(dir, mirror, async () => { entered.resolve(); await holding; return { output: 'ok' }; },
    { acceptance: { mode: 'off' }, routing: { scout: ['gemini'] } });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'two looks' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'one', capability: 'scout', prompt: 'first look', dependsOn: [] },
    { id: 'two', capability: 'scout', prompt: 'second look', dependsOn: ['one'] },
  ]);
  const other = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'another task' });
  other.base = head;
  other.planRaw = JSON.stringify([{ id: 'x', capability: 'scout', prompt: 'other look', dependsOn: [] }]);
  const save = scheduler.save.bind(scheduler);
  scheduler.save = (item, state, detail, ...args) => {
    save(item, state, detail, ...args);
    if (item.id === other.id && detail === 'x:waiting:gemini') waitingMember.resolve();
  };
  const first = scheduler.run(task, new AbortController().signal);
  await entered.promise;
  const second = scheduler.run(other, new AbortController().signal);
  await waitingMember.promise;
  const running = scheduler.status(task.id).live.steps[0];
  assert.equal(running.state, 'running');
  assert.equal(running.role, 'gemini');
  assert.ok(running.startedAt);
  const waiting = scheduler.status(other.id).live.steps[0];
  assert.equal(waiting.state, 'waiting_member');
  assert.equal(waiting.holder.taskId, task.id);
  assert.equal(waiting.holder.prompt, 'two looks');
  release();
  await Promise.all([first, second]);
  assert.equal(scheduler.status(task.id).live, undefined);   // finished tasks carry no live line
});

function waitForStop(signal, started) {
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    started.resolve();
  });
}

function checkAfterStallInterval(scheduler) {
  const now = scheduler.now;
  try {
    scheduler.now = () => now() + 1000;
    scheduler.watchStalls();
  } finally { scheduler.now = now; }
}

test('a step with no output for its stall time is stopped and goes to the lead, who reassigns it', { timeout: 10000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  const started = Promise.withResolvers();
  const scheduler = schedulerFor(dir, mirror, async ({ name, signal }) => {
    if (name === 'claude') return { output: decision('retry') };
    if (name === 'gemini') {
      // never writes anything: only the watchdog ends it
      await waitForStop(signal, started);
    }
    return { output: 'looked' };
  }, { acceptance: { mode: 'off' }, stallTimeoutMs: 50 });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'look' });
  task.base = head;
  task.planRaw = JSON.stringify([{ id: 'look', capability: 'scout', prompt: 'look around', dependsOn: [] }]);
  const run = scheduler.run(task, new AbortController().signal);
  await started.promise;
  checkAfterStallInterval(scheduler);
  await run;
  const events = scheduler.store.events(task.id).map((event) => event.detail);
  assert.ok(events.some((detail) => /^look:stalled:gemini:\d+$/.test(detail)), events.join(','));
  assert.match(task.lastStepFailure[0].error, /cli_stalled/);
  assert.equal(task.state, 'queued');            // the lead decided to retry with another member
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'completed');
  assert.equal(task.steps.find((step) => step.id === 'look').role, 'grok');
});

test('a stalled step tries another model of the same member before going to the lead', { timeout: 10000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  const started = Promise.withResolvers();
  const config = adapters('codex', 'claude', 'grok', 'gemini');
  config.gemini.profiles = { defaultModel: 'g-high', models: { 'g-high': {}, 'g-low': {} } };
  const runs = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, model, signal }) => {
    runs.push([name, model]);
    if (name === 'gemini' && model !== 'g-low') {
      await waitForStop(signal, started);
    }
    return { output: 'looked' };
  }, { acceptance: { mode: 'off' }, stallTimeoutMs: 50, adapters: config });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'look' });
  task.base = head;
  task.planRaw = JSON.stringify([{ id: 'look', capability: 'scout', prompt: 'look around', dependsOn: [] }]);
  const run = scheduler.run(task, new AbortController().signal);
  await started.promise;
  checkAfterStallInterval(scheduler);
  await run;
  assert.equal(task.state, 'completed');
  assert.equal(task.steps[0].role, 'gemini');        // same member
  assert.equal(task.steps[0].model, 'g-low');        // another model
  assert.ok(!runs.some(([name]) => name === 'claude'));   // the lead was not needed
  assert.ok(scheduler.store.events(task.id).some((event) => /^look:model_switch:gemini:/.test(event.detail)));
});

test('the person can guide a working member: the step resumes its session with the guidance', { timeout: 10000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  const started = Promise.withResolvers();
  const prompts = [];
  let first = true;
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt, signal, session, onSession }) => {
    prompts.push({ name, prompt, session });
    if (name === 'gemini' && first) {
      first = false;
      onSession('gemini-session');
      await waitForStop(signal, started);
    }
    return { output: 'done the right way' };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'look' });
  task.base = head;
  task.planRaw = JSON.stringify([{ id: 'look', capability: 'scout', prompt: 'look around', dependsOn: [] }]);
  const run = scheduler.run(task, new AbortController().signal);
  await started.promise;
  scheduler.steerStep(task, 'look', '只看 src 目录');
  await run;
  assert.equal(task.state, 'completed');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].name, 'gemini');                 // same member
  assert.equal(prompts[1].session, 'gemini-session');      // same conversation
  assert.match(prompts[1].prompt, /只看 src 目录/);
  assert.equal(task.steps[0].guidance[0].text, '只看 src 目录');
  assert.ok(scheduler.store.events(task.id).some((event) => event.detail === 'look:steered'));
  assert.throws(() => scheduler.steerStep(task, 'look', '再改改'), /step_finished/);
});

test('a failed step goes straight to the next model, which continues from its work; the person picks when automatic handover is off', async (t) => {
  const { dir, head, mirror } = await repository(t);
  const calls = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, model, prompt }) => {
    calls.push({ name, model, prompt });
    if (name === 'claude') return { output: decision('retry') };
    if (calls.filter((call) => call.name !== 'claude').length === 1) throw new Error('cli_exit_1');   // the first member fails
    return { output: 'done' };
  }, { acceptance: { mode: 'off' }, handoverLimit: 3 });
  t.after(() => scheduler.store.close());
  const task = failingScoutTask(scheduler, head);
  await scheduler.run(task, new AbortController().signal);
  const look = task.steps.find((step) => step.id === 'look');
  assert.equal(look.state, 'completed');
  assert.equal(look.handovers, 1);
  assert.equal(calls.filter((call) => call.name === 'claude').length, 0);        // no lead review
  const [first, second] = calls;
  assert.notEqual(first.name + first.model, second.name + second.model);      // another member or model took it over
  const savedCalls = scheduler.store.get('tasks', task.id).cliCalls;
  assert.deepEqual(savedCalls.map(({ provider, result, attempt }) => [provider, result, attempt]), [
    [first.name, 'failed', 1], [second.name, 'completed', 2],
  ]);
  assert.deepEqual(task.metrics.roleCalls, first.name === second.name ? { [first.name]: 2 } : { [first.name]: 1, [second.name]: 1 });
  assert.match(second.prompt, /You are taking over this step from .*which stopped: cli_exit_1/);
  assert.ok(scheduler.store.events(task.id).some((event) => /^look:handover:/.test(event.detail)));

  // Automatic handover off: the failed step waits for the person, who picks a member and model.
  calls.length = 0;
  const manual = failingScoutTask(scheduler, head);
  manual.autoHandover = false;
  await scheduler.run(manual, new AbortController().signal);
  const step = manual.steps.find((item) => item.id === 'look');
  assert.equal(step.state, 'waiting_choice');
  assert.equal(manual.state, 'awaiting_approval');
  assert.equal(manual.detail, 'handover_choice');
  assert.match(step.choice.error, /cli_exit_1/);
  assert.throws(() => scheduler.chooseHandover(manual, { stepId: 'look', role: 'claude' }), /invalid_handover/);   // never the lead
  scheduler.running.set(manual.id, new AbortController());     // keep pump from starting it here
  scheduler.chooseHandover(manual, { stepId: 'look', role: 'codex' });
  assert.equal(step.state, 'queued');
  assert.equal(step.role, 'codex');
  assert.equal(step.handoverFrom.error.includes('cli_exit_1'), true);
});

test('a planned step the lead calls accept-2 runs like any other step, and the step after it too', { timeout: 10000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  const ran = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt }) => {
    const id = /check the result/.test(prompt) ? 'accept-2' : /publish it/.test(prompt) ? 'push-2' : /look around/.test(prompt) ? 'look' : null;
    if (id) ran.push(id);
    return { output: 'done' };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'look' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'look', capability: 'scout', prompt: 'look around', dependsOn: [] },
    { id: 'accept-2', capability: 'scout', prompt: 'check the result', dependsOn: ['look'] },
    { id: 'push-2', capability: 'scout', prompt: 'publish it', dependsOn: ['accept-2'] },
  ]);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'completed', String(task.detail));
  assert.deepEqual(ran, ['look', 'accept-2', 'push-2']);
});

test('a planned acceptance that says rework stops the steps after it', { timeout: 10000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  const ran = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt }) => {
    if (/publish it/.test(prompt)) ran.push('push-2');
    if (/check the result/.test(prompt) && name !== 'claude') ran.push('accept-2');
    if (name === 'claude' && /check the result/.test(prompt)) {
      ran.push('accept-2');
      return { output: '```json\n' + JSON.stringify({ verdict: 'rework', summary: 'not on the branch yet', findings: [] }) + '\n```' };
    }
    if (name === 'claude') return { output: decision('fail') };
    return { output: 'done' };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'ship' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'accept-2', role: 'claude', capability: 'accept', prompt: 'check the result', dependsOn: [] },
    { id: 'push-2', capability: 'scout', prompt: 'publish it', dependsOn: ['accept-2'] },
  ]);
  await scheduler.run(task, new AbortController().signal).catch(() => {});
  assert.deepEqual(ran, ['accept-2'], 'push-2 never starts');
  const accept = task.steps.find((step) => step.id === 'accept-2');
  assert.equal(accept.state, 'failed');
  assert.match(accept.error, /^verdict_stops_plan: accept-2 rework — not on the branch yet/);
  assert.equal(task.steps.find((step) => step.id === 'push-2').state === 'completed', false);
});

test('a planned acceptance that says pass lets the step after it run', { timeout: 10000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  const ran = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt }) => {
    if (/publish it/.test(prompt)) ran.push('push-3');
    if (name === 'claude' && /check the result/.test(prompt)) {
      ran.push('accept-3');
      return { output: '```json\n' + JSON.stringify({ verdict: 'pass', summary: 'all checked', findings: [] }) + '\n```' };
    }
    return { output: 'done' };
  }, { acceptance: { mode: 'off' } });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'ship' });
  task.base = head;
  task.planRaw = JSON.stringify([
    { id: 'accept-3', role: 'claude', capability: 'accept', prompt: 'check the result', dependsOn: [] },
    { id: 'push-3', capability: 'scout', prompt: 'publish it', dependsOn: ['accept-3'] },
  ]);
  await scheduler.run(task, new AbortController().signal);
  assert.deepEqual(ran, ['accept-3', 'push-3']);
});

// 2026-12-03: push-2 was stopped by the person and the automatic handover started it again on the next model.
test('a step the person stops waits for the person; it is not handed to the next model', { timeout: 10000 }, async (t) => {
  const { dir, head, mirror } = await repository(t);
  const started = Promise.withResolvers();
  const calls = [];
  const scheduler = schedulerFor(dir, mirror, async ({ name, prompt, signal }) => {
    calls.push(name);
    if (/look around/.test(prompt)) await waitForStop(signal, started);
    return { output: 'done' };
  }, { acceptance: { mode: 'off' }, handoverLimit: 3 });
  t.after(() => scheduler.store.close());
  const task = failingScoutTask(scheduler, head, [{ id: 'after', capability: 'scout', prompt: 'then this', dependsOn: ['look'] }]);
  const run = scheduler.run(task, new AbortController().signal);
  await started.promise;
  scheduler.stopStep(task, 'look');
  await run;
  const look = task.steps.find((step) => step.id === 'look');
  assert.equal(look.state, 'waiting_choice');
  assert.match(look.choice.error, /stopped_by_person/);
  assert.ok(!look.handovers, 'not handed over');
  assert.equal(calls.length, 1, calls.join(','));
  assert.equal(task.state, 'awaiting_approval');
  assert.equal(task.steps.find((step) => step.id === 'after').state, 'queued');

  // A step between members (queued, nothing running it) is stopped the same way.
  const other = failingScoutTask(scheduler, head);
  scheduler.running.set(other.id, new AbortController());
  other.steps = [{ id: 'look', role: 'gemini', capability: 'scout', prompt: 'look around', dependsOn: [], state: 'queued', attempts: 1,
    history: [{ role: 'codex', model: 'm' }] }];
  other.state = 'running';
  scheduler.stopStep(other, 'look');
  assert.equal(other.steps[0].state, 'waiting_choice');
  assert.deepEqual(other.steps[0].choice.tried, ['codex/m']);
  assert.throws(() => scheduler.stopStep(other, 'look'), /step_not_running/);
});
