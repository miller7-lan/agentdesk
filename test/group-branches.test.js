// GROUP-SSH-BRANCHES §3.2–§3.4 (§7 step 5): each writer on its own branch, merged into the integration branch;
// a conflict goes back to the writer of the conflicting branch, then the lead accepts again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const Store = require('../orchestrator/store');
const { Scheduler } = require('../orchestrator/scheduler');
const T = require('../orchestrator/group-transfer');
const G = require('../group-git');

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'P', GIT_AUTHOR_EMAIL: 'p@x', GIT_COMMITTER_NAME: 'P', GIT_COMMITTER_EMAIL: 'p@x' };
const run = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

async function setup(t, plan, work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  run(project, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'app.txt'), 'title: old\nbody\n');
  run(project, 'add', '-A'); run(project, 'commit', '-q', '-m', 'base');
  const id = randomUUID();
  const state = path.join(dir, 'state');
  const repository = path.join(state, 'repos', 'mac.git');
  await G.startSnapshot(project, id);
  const bundle = path.join(dir, 'start.bundle');
  await G.bundleStart(project, id, bundle);
  T.importBundle(repository, id, bundle);
  const prompts = [];
  let planned = false;
  const scheduler = new Scheduler({
    config: {
      stateDir: state, quota: false, acceptance: { mode: 'off' }, groupFeatures: { sandboxBranches: true, stageGroups: true },
      adapters: Object.fromEntries(['codex', 'claude', 'grok'].map((name) => [name, { bin: name, env: {} }])),
      workspaces: { mac: { repository, sshBridge: 'mac' } },
      mcp: { socket: path.join(dir, 'mcp.sock'), capabilities: new Map() },
    },
    store: new Store(':memory:'),
    files: { endpoint: {}, call: async (...args) => { throw new Error('bridge_called:' + JSON.stringify(args[3]?.operation)); },
      download: async () => { throw new Error('bridge_called'); } },
    adapter: async (options) => {
      if (!planned) { planned = true; prompts.push(options.prompt); return { output: JSON.stringify(plan) }; }
      prompts.push(options.prompt);
      return work(options);
    },
  });
  scheduler.pump = () => {};
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(id, { workspace: 'mac', prompt: '改标题，加页脚' }, true);
  const signal = new AbortController().signal;
  await scheduler.run(task, signal);
  if (task.state === 'awaiting_approval') { scheduler.approveRound(task, task.groupPlan.rounds.at(-1)); await scheduler.run(task, signal); }
  return { task, project, state, id, repository, prompts };
}

const twoWriters = { summary: '两处改动', steps: [
  { id: 'title', capability: 'implement', role: 'codex', prompt: 'TITLE: change the title line', dependsOn: [] },
  { id: 'footer', capability: 'implement', role: 'grok', prompt: 'FOOTER: add a footer', dependsOn: [] },
] };

test('two writers on their own branches are merged into one result', { skip: process.platform === 'win32' }, async (t) => {
  let running = 0; let peak = 0;
  const { task, project, state, id, repository, prompts } = await setup(t, twoWriters, async ({ cwd, prompt }) => {
    running += 1; peak = Math.max(peak, running);
    // Wait for the other writer to start (up to 5 s) instead of a fixed 50 ms window: a slow CI machine may need longer
    // to set up the second worktree, while a serial scheduler still never reaches two at once.
    for (const until = Date.now() + 5000; peak < 2 && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 10));
    running -= 1;
    const file = path.join(cwd, 'app.txt');
    if (/TITLE:/.test(prompt)) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('title: old', 'title: new'));
    else fs.writeFileSync(path.join(cwd, 'footer.txt'), 'footer\n');
    return { output: 'done' };
  });
  assert.equal(task.detail, 'merge_ready', task.detail);
  assert.equal(peak, 2);   // the two writers ran at the same time
  assert.match(prompts.find((p) => /TITLE:/.test(p)), /brief for the lead/);
  assert.match(prompts[0], /own Git branch in the sandbox/);
  const log = run(repository, 'log', '--format=%s', 'agentdesk/result/' + id);
  assert.match(log, /合并 codex 的改动（title）/);
  assert.match(log, /合并 grok 的改动（footer）/);
  await G.mergeBack(project, { taskId: id, title: 't', branch: 'main', bundle: T.resultFile(state, 'mac', id) });
  assert.equal(fs.readFileSync(path.join(project, 'app.txt'), 'utf8'), 'title: new\nbody\n');
  assert.equal(fs.readFileSync(path.join(project, 'footer.txt'), 'utf8'), 'footer\n');
});

test('a conflict goes back to the writer of the conflicting branch, then everything is merged', { skip: process.platform === 'win32' }, async (t) => {
  const plan = { summary: '两人改同一行', steps: [
    { id: 'red', capability: 'implement', role: 'codex', prompt: 'RED: set the title to red', dependsOn: [] },
    { id: 'blue', capability: 'implement', role: 'grok', prompt: 'BLUE: set the title to blue', dependsOn: [] },
  ] };
  const { task, project, state, id, prompts } = await setup(t, plan, async ({ cwd, prompt }) => {
    const file = path.join(cwd, 'app.txt');
    const text = fs.readFileSync(file, 'utf8');
    if (/conflict markers/.test(prompt)) {
      assert.match(text, /^<<<<<<< /m);
      fs.writeFileSync(file, 'title: red and blue\nbody\n');
      return { output: 'resolved' };
    }
    fs.writeFileSync(file, text.replace('title: old', /RED:/.test(prompt) ? 'title: red' : 'title: blue'));
    return { output: 'done' };
  });
  assert.equal(task.detail, 'merge_ready', task.detail);
  const resolve = task.steps.find((step) => step.id === 'resolve-1');
  assert.ok(resolve, 'a resolve step was added');
  assert.equal(resolve.reworkOf, 'blue');
  assert.match(prompts.find((p) => /conflict markers/.test(p)), /app\.txt/);
  await G.mergeBack(project, { taskId: id, title: 't', branch: 'main', bundle: T.resultFile(state, 'mac', id) });
  assert.equal(fs.readFileSync(path.join(project, 'app.txt'), 'utf8'), 'title: red and blue\nbody\n');
});

test('markers left behind are still a conflict; after three rounds the task waits for the person', { skip: process.platform === 'win32' }, async (t) => {
  const plan = { summary: 'x', steps: [
    { id: 'red', capability: 'implement', role: 'codex', prompt: 'RED', dependsOn: [] },
    { id: 'blue', capability: 'implement', role: 'grok', prompt: 'BLUE', dependsOn: [] },
  ] };
  const { task } = await setup(t, plan, async ({ cwd, prompt }) => {
    const file = path.join(cwd, 'app.txt');
    if (/conflict markers/.test(prompt)) return { output: 'I left it' };
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('title: old', /RED/.test(prompt) ? 'title: red' : 'title: blue'));
    return { output: 'done' };
  });
  assert.equal(task.state, 'needs_review');
  assert.match(task.detail, /^integration_conflict:/);
  assert.equal(task.integrationConflicts, 4);
});

// 2026-12-03 (task 2a45dd0c): impl-core wrote 273 files, then impl-app, mac-test and fix each started on the empty
// base, found nothing and still counted as completed. A writer after a writer builds on its work.
const chained = { summary: '先写核心再写界面', steps: [
  { id: 'core', capability: 'implement', role: 'codex', prompt: 'CORE: write core.txt', dependsOn: [] },
  { id: 'ui', capability: 'implement', role: 'grok', prompt: 'UI: build on core.txt', dependsOn: ['core'] },
] };

test('a writer after a writer starts from its changes and its patch replaces the earlier one', { skip: process.platform === 'win32' }, async (t) => {
  let seenCore = null;
  const { task, prompts, repository, id } = await setup(t, chained, async ({ cwd, prompt }) => {
    if (/CORE:/.test(prompt)) fs.writeFileSync(path.join(cwd, 'core.txt'), 'core\n');
    else {
      seenCore = fs.existsSync(path.join(cwd, 'core.txt')) ? fs.readFileSync(path.join(cwd, 'core.txt'), 'utf8') : null;
      fs.writeFileSync(path.join(cwd, 'ui.txt'), 'ui\n');
    }
    return { output: 'done' };
  });
  assert.equal(seenCore, 'core\n');
  const core = task.steps.find((step) => step.id === 'core');
  const ui = task.steps.find((step) => step.id === 'ui');
  assert.deepEqual(ui.builtOn, ['core']);
  assert.equal(core.supersededBy, 'ui');
  assert.deepEqual([...ui.paths].sort(), ['core.txt', 'ui.txt']);
  assert.match(prompts.find((p) => /UI:/.test(p)), /already holds the uncommitted changes of core/);
  assert.equal(task.detail, 'merge_ready', task.detail);
  const tree = run(repository, 'ls-tree', '-r', '--name-only', 'agentdesk/result/' + id).split('\n');
  assert.ok(tree.includes('core.txt') && tree.includes('ui.txt'), tree.join(','));
});

test('a member that reports failed is not counted as done and is not handed to the next model', { skip: process.platform === 'win32' }, async (t) => {
  const { task } = await setup(t, chained, async ({ prompt }) => {
    if (/CORE:/.test(prompt)) return { output: '缺少输入，无法继续。\n```agentdesk-report\n{"goal":"写核心","result":"failed","summary":"工作区是空的","changes":[],"needsYou":""}\n```' };
    return { output: 'done' };
  });
  const core = task.steps.find((step) => step.id === 'core');
  assert.notEqual(core.state, 'completed');
  assert.match(String(core.error || task.lastStepFailure?.[0]?.error || ''), /member_reported_failed: 工作区是空的/);
  assert.ok(!core.handovers, 'not handed over to another model');
  assert.notEqual(task.steps.find((step) => step.id === 'ui').state, 'completed');
});

// 2026-12-03: steps that were ready at 00:29 waited 25 minutes for one slow step of the same wave.
test('a step starts as soon as its own dependencies are done, not after the whole wave', { skip: process.platform === 'win32' }, async (t) => {
  const plan = { summary: '一慢一快', steps: [
    { id: 'slow', capability: 'implement', role: 'codex', prompt: 'SLOW: take long', dependsOn: [] },
    { id: 'fast', capability: 'implement', role: 'grok', prompt: 'FAST: quick', dependsOn: [] },
    { id: 'next', capability: 'implement', role: 'grok', prompt: 'NEXT: after fast', dependsOn: ['fast'] },
  ] };
  const order = [];
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const { task } = await setup(t, plan, async ({ cwd, prompt }) => {
    const name = /SLOW:/.test(prompt) ? 'slow' : /FAST:/.test(prompt) ? 'fast' : 'next';
    order.push('start:' + name);
    if (name === 'slow') await slowGate;
    if (name === 'next') releaseSlow();   // only reached while slow is still running
    fs.writeFileSync(path.join(cwd, name + '.txt'), name + '\n');
    order.push('end:' + name);
    return { output: 'done' };
  });
  assert.ok(order.indexOf('start:next') < order.indexOf('end:slow'), order.join(','));
  assert.equal(task.detail, 'merge_ready', task.detail);
});

test('a member that reports partial stops the steps that build on it; a partial step nothing waits on stays done', { skip: process.platform === 'win32' }, async (t) => {
  const partial = (text) => text + '\n```agentdesk-report\n{"goal":"写","result":"partial","summary":"只做了一半","changes":[],"needsYou":""}\n```';
  const { task } = await setup(t, chained, async ({ cwd, prompt, readonly }) => {
    if (readonly) return { output: 'done' };
    if (/CORE:/.test(prompt)) { fs.writeFileSync(path.join(cwd, 'core.txt'), 'half\n'); return { output: partial('核心写了一半') }; }
    return { output: 'done' };
  });
  const core = task.steps.find((step) => step.id === 'core');
  assert.notEqual(core.state, 'completed');
  assert.match(String(core.error || task.lastStepFailure?.[0]?.error || ''), /member_reported_partial: 只做了一半/);
  assert.ok(!core.handovers, 'not handed over to another model');
  assert.notEqual(task.steps.find((step) => step.id === 'ui').state, 'completed');

  const { task: alone } = await setup(t, twoWriters, async ({ cwd, prompt }) => {
    if (/TITLE:/.test(prompt)) { fs.writeFileSync(path.join(cwd, 'title.txt'), 'x\n'); return { output: partial('写了一半') }; }
    fs.writeFileSync(path.join(cwd, 'footer.txt'), 'f\n');
    return { output: 'done' };
  });
  const title = alone.steps.find((step) => step.id === 'title');
  assert.equal(title.state, 'completed');
  assert.equal(title.report.result, 'partial');
});

test('a writer two hops down the chain still starts from the first writer\'s work', { skip: process.platform === 'win32' }, async (t) => {
  const three = { summary: '三步', steps: [
    { id: 'a', capability: 'implement', role: 'codex', prompt: 'A: write a.txt', dependsOn: [] },
    { id: 'b', capability: 'implement', role: 'grok', prompt: 'B: write b.txt', dependsOn: ['a'] },
    { id: 'c', capability: 'implement', role: 'codex', prompt: 'C: read both', dependsOn: ['b'] },
  ] };
  let seen = null;
  const { task } = await setup(t, three, async ({ cwd, prompt }) => {
    if (/A:/.test(prompt)) fs.writeFileSync(path.join(cwd, 'a.txt'), 'a\n');
    else if (/B:/.test(prompt)) fs.writeFileSync(path.join(cwd, 'b.txt'), 'b\n');
    else { seen = ['a.txt', 'b.txt'].filter((name) => fs.existsSync(path.join(cwd, name))); fs.writeFileSync(path.join(cwd, 'c.txt'), 'c\n'); }
    return { output: 'done' };
  });
  assert.deepEqual(seen, ['a.txt', 'b.txt']);
  const c = task.steps.find((step) => step.id === 'c');
  assert.deepEqual(c.builtOn, ['b']);
  assert.deepEqual([...c.paths].sort(), ['a.txt', 'b.txt', 'c.txt']);
});

test('earlier writers whose patches clash: the next writer fails with upstream_patch_failed and does not run', { skip: process.platform === 'win32' }, async (t) => {
  const clash = { summary: '两人改同一行', steps: [
    { id: 'x', capability: 'implement', role: 'codex', prompt: 'X: title x', dependsOn: [] },
    { id: 'y', capability: 'implement', role: 'grok', prompt: 'Y: title y', dependsOn: [] },
    { id: 'z', capability: 'implement', role: 'codex', prompt: 'Z: build on both', dependsOn: ['x', 'y'] },
  ] };
  let zRan = false;
  const { task } = await setup(t, clash, async ({ cwd, prompt, readonly }) => {
    if (readonly) return { output: 'done' };
    if (/X:/.test(prompt)) fs.writeFileSync(path.join(cwd, 'app.txt'), 'title: x\nbody\n');
    else if (/Y:/.test(prompt)) fs.writeFileSync(path.join(cwd, 'app.txt'), 'title: y\nbody\n');
    else zRan = true;
    return { output: 'done' };
  });
  const z = task.steps.find((step) => step.id === 'z');
  assert.equal(zRan, false, 'the member never ran on a tree missing an earlier writer\'s work');
  assert.notEqual(z.state, 'completed');
  assert.match(String(z.error || task.lastStepFailure?.map((item) => item.error).join(' ') || ''), /upstream_patch_failed:/);
  assert.ok(!z.handovers, 'a clash is not handed to another model');
});
