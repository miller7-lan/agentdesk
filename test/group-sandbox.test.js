// GROUP-SSH-BRANCHES stage 1–3 end to end: the app's start snapshot in, one result branch out, merged by the app.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const Store = require('../orchestrator/store');
const { Scheduler } = require('../orchestrator/scheduler');
const transfer = require('../orchestrator/group-transfer');
const G = require('../group-git');

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'P', GIT_AUTHOR_EMAIL: 'p@x', GIT_COMMITTER_NAME: 'P', GIT_COMMITTER_EMAIL: 'p@x' };
const run = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

// The orchestrator runs on VPS2 (Linux) only, like the other scheduler end-to-end tests.
test('sandbox task: the app’s start snapshot is the base, no Bridge call, the result comes back as one commit the app merges', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-sb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  run(project, 'init', '-q', '-b', 'main');
  run(project, 'config', 'user.name', 'Person'); run(project, 'config', 'user.email', 'person@example.com');
  fs.writeFileSync(path.join(project, 'README.md'), 'base\n');
  run(project, 'add', '-A'); run(project, 'commit', '-q', '-m', 'base');
  fs.writeFileSync(path.join(project, 'notes.txt'), 'uncommitted notes\n');   // goes along in the snapshot

  const id = randomUUID();
  const repository = path.join(dir, 'state', 'repos', 'mac.git');
  // App: snapshot + bundle; VPS2 (group-put): import into the workspace repository.
  await G.startSnapshot(project, id);
  const bundle = path.join(dir, 'start.bundle');
  await G.bundleStart(project, id, bundle, { syncKey: 'mac' });
  const start = transfer.importBundle(repository, id, bundle);
  await G.markSynced(project, id, 'mac');

  const replies = [
    JSON.stringify({ summary: '在 README 加一行', steps: [{ id: 'edit', capability: 'implement', prompt: '在 README.md 末尾加一行 AI', dependsOn: [] }] }),
    ({ cwd, readonly }) => {
      assert.equal(readonly, false);
      assert.equal(fs.readFileSync(path.join(cwd, 'notes.txt'), 'utf8'), 'uncommitted notes\n');   // works on the snapshot
      fs.appendFileSync(path.join(cwd, 'README.md'), 'AI\n');
      fs.mkdirSync(path.join(cwd, '__pycache__'));
      fs.writeFileSync(path.join(cwd, '__pycache__', 'x.cpython-312.pyc'), 'bytecode');   // a test run's byproduct
      return { output: '加了一行。' };
    },
  ];
  const scheduler = new Scheduler({
    config: {
      stateDir: path.join(dir, 'state'), quota: false, acceptance: { mode: 'off' },
      groupFeatures: { sandboxBranches: true },
      adapters: Object.fromEntries(['codex', 'claude', 'grok'].map((name) => [name, { bin: name, env: {} }])),
      workspaces: { mac: { repository, sshBridge: 'mac' } },
      mcp: { socket: path.join(dir, 'mcp.sock'), capabilities: new Map() },
    },
    store: new Store(':memory:'),
    files: { endpoint: {}, call: async (...args) => { throw new Error('bridge_called:' + JSON.stringify(args[3]?.operation)); },
      download: async () => { throw new Error('bridge_called'); } },
    adapter: async (options) => {
      const reply = replies.shift();
      return typeof reply === 'function' ? reply(options) : { output: reply ?? '' };
    },
  });
  t.after(() => scheduler.store.close());
  assert.equal(scheduler.features?.sandboxBranches, true);
  const task = scheduler.submit(id, { workspace: 'mac', prompt: '在 README 加一行 AI' }, true);
  const signal = new AbortController().signal;
  await scheduler.run(task, signal);
  assert.equal(task.start.commit, start);
  assert.equal(task.groupPlan.base, start);
  if (task.state === 'awaiting_approval') {
    scheduler.approveRound(task, task.groupPlan.rounds.at(-1));
    await scheduler.run(task, signal);
  }
  assert.equal(task.state, 'needs_review', task.detail);
  assert.equal(task.detail, 'merge_ready');
  assert.deepEqual(task.result.files, ['README.md']);
  assert.equal(task.base, start);
  const result = transfer.resultFile(path.join(dir, 'state'), 'mac', id);
  assert.ok(fs.existsSync(result));
  assert.equal(scheduler.status(id).result.commit, task.result.commit);

  // App: group-get, merge into the person's branch, tell VPS2.
  fs.appendFileSync(path.join(project, 'notes.txt'), 'more\n');   // kept through the merge
  const merged = await G.mergeBack(project, { taskId: id, title: task.result.title, body: task.result.summary, branch: 'main', bundle: result });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), 'base\nAI\n');
  assert.equal(fs.existsSync(path.join(project, '__pycache__')), false);
  assert.equal(fs.readFileSync(path.join(project, 'notes.txt'), 'utf8'), 'uncommitted notes\nmore\n');
  assert.equal(run(project, 'log', '-1', '--format=%s'), 'AgentDesk：在 README 加一行 AI');
  await scheduler.apply(task);
  assert.equal(task.state, 'completed');
  assert.equal(task.detail, 'merged');
});

test('group-put: a device reaches only its own workspaces; a bundle on a cleaned-up repository asks for a full one', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-gp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { workspaces: { mac: { repository: path.join(dir, 'mac.git'), sshBridge: 'mac' }, windows: { repository: path.join(dir, 'w.git'), sshBridge: 'windows' } } };
  assert.throws(() => transfer.parse('group-put windows abc 10', 'mac', () => config), /group_workspace_not_allowed/);
  assert.throws(() => transfer.parse('group-put mac ../x 10', 'mac', () => config), /group_request_invalid/);
  assert.equal(transfer.parse('group-get mac abc', 'mac', () => config).repository, path.join(dir, 'mac.git'));

  const project = path.join(dir, 'p');
  fs.mkdirSync(project);
  run(project, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'a'), '1\n'); run(project, 'add', '-A'); run(project, 'commit', '-q', '-m', 'a');
  await G.startSnapshot(project, 'one');
  await G.bundleStart(project, 'one', path.join(dir, '1.bundle'), { syncKey: 'mac' });
  await G.markSynced(project, 'one', 'mac');
  fs.writeFileSync(path.join(project, 'a'), '2\n');
  await G.startSnapshot(project, 'two');
  await G.bundleStart(project, 'two', path.join(dir, '2.bundle'), { syncKey: 'mac' });
  // The repository on VPS2 never got "one" (deleted since): the incremental bundle cannot be used.
  assert.throws(() => transfer.importBundle(path.join(dir, 'mac.git'), 'two', path.join(dir, '2.bundle')), /bundle_prerequisite_missing/);
  await G.bundleStart(project, 'two', path.join(dir, '2full.bundle'), { full: true });
  assert.match(transfer.importBundle(path.join(dir, 'mac.git'), 'two', path.join(dir, '2full.bundle')), /^[0-9a-f]{40}$/);

  // Streaming through main(): the commit is printed; a short upload is refused.
  const { PassThrough } = require('node:stream');
  const bytes = fs.readFileSync(path.join(dir, '2full.bundle'));
  const put = async (size, body) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let printed = '';
    let code = 0;
    output.on('data', (chunk) => { printed += chunk; });
    const done = transfer.main({ original: `group-put mac two ${size}`, device: 'mac', state: dir, input, output,
      readConfig: () => config, exit: (value) => { code = value; }, stderr: { write() {} } });
    input.end(body);
    await done;
    return { code, printed: printed.trim() };
  };
  assert.deepEqual(await put(bytes.length, bytes), { code: 0, printed: run(path.join(dir, 'mac.git'), 'rev-parse', 'refs/agentdesk/start/two') });
  assert.equal((await put(bytes.length + 5, bytes)).code, 5);
});
