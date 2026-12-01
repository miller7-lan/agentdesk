const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const Store = require('../orchestrator/store');
const { Scheduler } = require('../orchestrator/scheduler');
const { execute } = require('../orchestrator/command-runs');
const projectGit = require('../orchestrator/project-git');

const gitAvailable = (() => { try { execFileSync('git', ['--version']); return true; } catch { return false; } })();
const signal = () => new AbortController().signal;
const runGit = (root, args, s) => execute(root, 'git', args, 30000, s, process.env, 64000);

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

test('project check: a plain folder is not a repository; init makes one commit and a .gitignore', { skip: !gitAvailable }, async (t) => {
  const root = tempDir(t, 'ad-landing-');
  fs.writeFileSync(path.join(root, 'notes.md'), 'hello\n');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  const found = await projectGit.findGit({}, signal());
  assert.ok(found?.version);
  const before = await projectGit.projectCheck({ git: runGit, found }, root, signal());
  assert.equal(before.repo, false);
  assert.equal(before.hasCommit, false);
  assert.equal(before.files, 2);

  const done = await projectGit.initProject({ git: runGit, found }, root, signal());
  assert.equal(done.initialized, true);
  assert.equal(done.wroteIgnore, true);
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(files, ['.gitignore', 'notes.md']);   // .env stays out
  const after = await projectGit.projectCheck({ git: runGit, found }, root, signal());
  assert.deepEqual([after.repo, after.hasCommit], [true, true]);

  // Running it again keeps the existing commit.
  const again = await projectGit.initProject({ git: runGit, found }, root, signal());
  assert.equal(again.initialized, false);
  assert.equal(again.head, done.head);
});

test('project check: an empty repository only gets a commit; a sub folder of a repository is refused', { skip: !gitAvailable }, async (t) => {
  const root = tempDir(t, 'ad-landing-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.writeFileSync(path.join(root, '.gitignore'), 'tmp/\n');
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  const found = await projectGit.findGit({}, signal());
  const empty = await projectGit.projectCheck({ git: runGit, found }, root, signal());
  assert.deepEqual([empty.repo, empty.hasCommit], [true, false]);
  const done = await projectGit.initProject({ git: runGit, found }, root, signal());
  assert.equal(done.wroteIgnore, false);
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), 'tmp/\n');

  const inner = path.join(root, 'inner');
  fs.mkdirSync(inner);
  const state = await projectGit.projectCheck({ git: runGit, found }, inner, signal());
  assert.equal(state.insideOtherRepo, true);
  await assert.rejects(projectGit.initProject({ git: runGit, found }, inner, signal()), /project_inside_other_repo/);
});

test('project check: too many files are refused before git init', { skip: !gitAvailable }, async (t) => {
  const root = tempDir(t, 'ad-landing-');
  for (let index = 0; index < 12; index += 1) fs.writeFileSync(path.join(root, index + '.txt'), 'x');
  const size = await projectGit.measure(root, { files: 10, bytes: 1e9 });
  assert.equal(size.tooLarge, true);
  assert.equal((await projectGit.measure(root)).tooLarge, false);
});

test('no git on the computer: findGit gives null and the check says so', async () => {
  const found = await projectGit.findGit({ git: '/nonexistent/git' }, signal(), async (cwd, binary) => {
    const error = new Error('spawn ' + binary + ' ENOENT');
    error.code = 'ENOENT';
    throw error;
  });
  assert.equal(found, null);
  const state = await projectGit.projectCheck({ git: () => { throw new Error('unused'); }, found }, '/tmp', signal());
  assert.equal(state.git, null);
});

function setup(t, replies, bridge) {
  const dir = tempDir(t, 'ad-landing-plan-');
  const mirror = path.join(dir, 'mirror.git');
  execFileSync('git', ['init', '-q', '--bare', mirror]);
  const prompts = [];
  const calls = [];
  const scheduler = new Scheduler({
    config: {
      stateDir: dir, quota: false, acceptance: { mode: 'off' },
      adapters: Object.fromEntries(['codex', 'claude', 'grok'].map((name) => [name, { bin: name, env: {} }])),
      workspaces: { win: { repository: mirror } },
      mcp: { socket: path.join(dir, 'mcp.sock'), capabilities: new Map() },
    },
    store: new Store(':memory:'),
    files: { endpoint: {}, call: async (route, taskId, kind, body) => { calls.push(body); return bridge(body); } },
    adapter: async (options) => {
      prompts.push(options.prompt);
      const reply = replies.shift();
      if (typeof reply === 'function') return reply(options);
      return { output: reply ?? '' };
    },
  });
  t.after(() => scheduler.store.close());
  return { scheduler, prompts, calls, dir };
}

test('a question on a project that is not a Git repository is answered by the lead directly', { skip: !gitAvailable }, async (t) => {
  const { scheduler, prompts, calls } = setup(t, [JSON.stringify({ answer: '## 步骤\n1. 安装 muse\n2. 连接 AgentDesk' })],
    (body) => {
      if (body.operation === 'git_project_check') return { git: '2.45', repo: false, hasCommit: false, insideOtherRepo: false, files: 3 };
      throw new Error('unexpected ' + body.operation);
    });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '我该怎么搭建 muse 操控 agentdesk' }, true);
  await scheduler.run(task, signal());
  assert.equal(task.state, 'completed');
  assert.equal(task.detail, 'answered');
  assert.match(task.answer, /安装 muse/);
  assert.deepEqual(calls.map((body) => body.operation), ['git_project_check']);   // no baseline, no snapshot
  assert.match(prompts[0], /on_computer/, 'read on the computer like a single chat');
  assert.match(prompts[0], /"answer"/);
  assert.equal(scheduler.status(task.id).plan.rounds.at(-1).answer, task.answer);
});

test('work that needs the project asks to initialize it, then plans again on the real snapshot', { skip: !gitAvailable }, async (t) => {
  let ready = false;
  const { scheduler, calls } = setup(t, [
    JSON.stringify({ summary: '修改 README', steps: [{ id: 'edit', capability: 'implement', prompt: 'edit README' }] }),
  ], (body) => {
    if (body.operation === 'git_project_check') return ready ? { git: '2.45', repo: true, hasCommit: true } : { git: '2.45', repo: false, hasCommit: false };
    if (body.operation === 'git_init_project') { assert.equal(body.confirmed, true); ready = true; return { initialized: true, head: 'x' }; }
    if (body.operation === 'git_project_snapshot') throw new Error('stop_here');
    throw new Error('unexpected ' + body.operation);
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '改一下 README' }, true);
  await scheduler.run(task, signal());
  assert.equal(task.state, 'awaiting_details');
  assert.equal(task.detail, 'project_not_git');
  const round = task.groupPlan.rounds.at(-1);
  assert.equal(round.action, 'init_git');
  assert.match(round.questions[0], /初始化项目/);
  assert.equal(round.summary, '修改 README');

  await scheduler.prepareProject(task, { revision: round.revision, action: 'init' });
  assert.equal(task.state, 'queued');
  assert.equal(task.detail, 'project_initialized');
  // Planning again goes for the real snapshot now (the stub stops there: it is a plain error, shown in words).
  await assert.rejects(scheduler.run(task, signal()), /stop_here/);
  assert.ok(calls.some((body) => body.operation === 'git_project_snapshot'));
  assert.equal(task.groupPlan.wantsChanges, true, 'the changes are still to be made on the snapshot');
});

test('no Git: the round offers to install it; "skip" plans again for an answer only', { skip: !gitAvailable }, async (t) => {
  const { scheduler, prompts } = setup(t, [
    JSON.stringify({ summary: '改代码', steps: [{ id: 'edit', capability: 'implement', prompt: 'edit' }] }),
    JSON.stringify({ answer: '直接这样做……' }),
  ], (body) => {
    if (body.operation === 'git_project_check') return { git: null };
    throw new Error('unexpected ' + body.operation);
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '帮我改代码' }, true);
  await scheduler.run(task, signal());
  assert.equal(task.detail, 'git_missing');
  assert.equal(task.groupPlan.rounds.at(-1).action, 'install_git');
  await scheduler.prepareProject(task, { revision: task.groupPlan.rounds.at(-1).revision, action: 'skip' });
  await scheduler.run(task, signal());
  assert.match(prompts[1], /without using the project/);
  assert.equal(task.detail, 'answered');
});

test('reading and reviewing never take a snapshot: the lead reads on the computer and answers', { skip: !gitAvailable }, async (t) => {
  const { scheduler, prompts, calls } = setup(t, [JSON.stringify({ answer: '架构说明：……' })], (body) => {
    if (body.operation === 'git_project_check') return { git: '2.45', repo: true, hasCommit: true };
    throw new Error('unexpected ' + body.operation);
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '审核一下这个项目的架构' }, true);
  await scheduler.run(task, signal());
  assert.equal(task.state, 'completed');
  assert.deepEqual(calls.map((body) => body.operation), ['git_project_check'], 'no snapshot for reading');
  assert.match(prompts[0], /on_computer/);
});

test('changes take the snapshot; a problem then asks carefully, and 「好了」 takes it again before planning', { skip: !gitAvailable }, async (t) => {
  let fail = true;
  const { scheduler, calls } = setup(t, [
    JSON.stringify({ summary: '修改 README', steps: [{ id: 'edit', capability: 'implement', prompt: 'edit README' }] }),
  ], (body) => {
    if (body.operation === 'git_project_check') return { git: '2.45', repo: true, hasCommit: true };
    if (body.operation === 'git_project_snapshot') {
      if (fail) { const error = new Error('project_snapshot_unmerged'); error.remoteConfirmed = true; throw error; }
      throw new Error('stop_here');
    }
    throw new Error('unexpected ' + body.operation);
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '改一下 README' }, true);
  await scheduler.run(task, signal());
  assert.equal(task.state, 'awaiting_details');
  assert.match(task.groupPlan.rounds.at(-1).questions[0], /改文件.*合并冲突/s);
  fail = false;
  scheduler.updatePlan(task, { operation: 'plan_reply', revision: task.groupPlan.rounds.at(-1).revision, reply: '好了' });
  await assert.rejects(scheduler.run(task, signal()), /stop_here/, 'the snapshot is taken again first');
  assert.equal(calls.filter((body) => body.operation === 'git_project_snapshot').length, 2);
});

test('a project that changed while it was read for changes is read again, without asking', { skip: !gitAvailable }, async (t) => {
  let reads = 0;
  const { scheduler } = setup(t, [JSON.stringify({ summary: '改', steps: [{ id: 'edit', capability: 'implement', prompt: 'edit' }] })], (body) => {
    if (body.operation === 'git_project_check') return { git: '2.45', repo: true, hasCommit: true };
    if (body.operation === 'git_project_snapshot') { reads += 1; const error = new Error('plan_workspace_changed'); error.remoteConfirmed = true; throw error; }
    throw new Error('unexpected ' + body.operation);
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '改' }, true);
  await scheduler.run(task, signal());
  assert.equal(reads, 3, 'read again twice before asking');
});

test('direct changes (like a single chat) run without a snapshot', { skip: !gitAvailable }, async (t) => {
  const { scheduler, calls } = setup(t, [JSON.stringify({ summary: '直接改', steps: [{ id: 'edit', capability: 'implement', prompt: 'edit' }] })], (body) => {
    if (body.operation === 'git_project_check') return { git: '2.45', repo: true, hasCommit: true };
    throw new Error('unexpected ' + body.operation);
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '改', editMode: 'direct', approval: 'always' }, true);
  await scheduler.run(task, signal());
  assert.equal(task.state, 'awaiting_approval');
  assert.equal(task.editMode, 'direct');
  assert.ok(task.groupPlan.live);
  assert.ok(!calls.some((body) => body.operation === 'git_project_snapshot'));
});

test('an old Bridge that does not know the check keeps the old behaviour', async (t) => {
  const { scheduler } = setup(t, [], (body) => {
    if (body.operation === 'git_project_check') { const error = new Error('command_not_authorized'); error.remoteConfirmed = true; throw error; }
    throw new Error('unexpected ' + body.operation);
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: 'x' }, true);
  assert.deepEqual(await scheduler.projectReadiness(task, signal()), { ready: true, legacy: true });
});

test('"让组长重新来" gives the lead the earlier failure to plan around', { skip: !gitAvailable }, async (t) => {
  const { scheduler, prompts } = setup(t, [JSON.stringify({ answer: '换个办法' })], (body) => {
    if (body.operation === 'git_project_check') return { git: '2.45', repo: false, hasCommit: false };
    throw new Error('unexpected ' + body.operation);
  });
  const first = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '问题' }, true);
  scheduler.save(first, 'failed', 'git_status_failed');
  const retry = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '问题（重新来）', replyTo: first.id }, true);
  assert.equal(retry.previousAttempt.detail, 'git_status_failed');
  await scheduler.run(retry, signal());
  assert.match(prompts[0], /previousAttempt/);
  assert.match(prompts[0], /git_status_failed/);
});

test('the snapshot leaves large new files out (the lead reads them on demand) and keeps the small changes', { skip: !gitAvailable }, async (t) => {
  const { WindowsOperations } = require('../orchestrator/windows');
  const root = tempDir(t, 'ad-snapshot-large-');
  execFileSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'init']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(root, '计划书.pdf'), Buffer.alloc(3 * 1024 * 1024, 1));
  fs.writeFileSync(path.join(root, 'note.md'), 'small\n');
  const ops = Object.create(WindowsOperations.prototype);
  ops.config = { stateDir: root, workspaces: {} };
  const result = await ops.projectSnapshot(root, new AbortController().signal);
  assert.deepEqual(result.skipped, ['计划书.pdf']);
  const patch = result.bytes.toString();
  assert.match(patch, /\+two/);
  assert.match(patch, /note\.md/);
  assert.doesNotMatch(patch, /pdf/);
});

test('direct changes: the member gets the file tools, and a step that wrote nothing on the computer is not done', { skip: !gitAvailable }, async (t) => {
  const seen = [];
  const { scheduler } = setup(t, [
    JSON.stringify({ summary: '直接改', steps: [{ id: 'edit', capability: 'implement', prompt: 'edit app.js', role: 'codex' }] }),
    ({ mcp, prompt }) => { seen.push({ mcp: Boolean(mcp), prompt }); return { output: '已修改 app.js' }; },
  ], (body) => {
    if (body.operation === 'git_project_check') return { git: '2.45', repo: true, hasCommit: true };
    throw new Error('unexpected ' + body.operation);
  });
  const task = scheduler.submit(randomUUID(), { workspace: 'win', prompt: '改 app.js', editMode: 'direct', approval: 'auto', autoHandover: false }, true);
  await scheduler.run(task, signal());
  await scheduler.run(task, signal());
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mcp, true, 'the file tools are there to change the project on the computer');
  assert.match(seen[0].prompt, /change the files in that project folder yourself/);
  const step = task.steps.find((item) => item.id === 'edit');
  assert.notEqual(step.state, 'completed');
  assert.match(String(step.error), /direct_edit_not_written/);
});

test('直接改 on the Bridge: inside the project only, only with the mark, only in a writable workspace', async (t) => {
  const { WindowsOperations } = require('../orchestrator/windows');
  const base = tempDir(t, 'ad-direct-');
  const project = path.join(base, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'app.js'), 'export const answer = 1;\n');
  const make = (write) => new WindowsOperations({ store: new Store(':memory:'),
    config: { stateDir: path.join(base, 'bridge-' + write), readAnyFolder: true, writeAnyFolder: true, workspaces: { w: { root: project, write } } } });
  const call = (bridge, { path: target, content, version = null, ...rest }) => bridge.call({ task_id: randomUUID(), kind: 'file.write', id: randomUUID(),
    body: { workspace: 'w', root: 'computer', anyFolder: true, operation: 'write_batch', items: [{ path: target, version, content, encoding: 'utf8' }], ...rest } })
    .then((value) => { const failed = value.results?.find((item) => item.status !== 'written'); if (failed) throw new Error(failed.error); return value; });
  const bridge = make(true);
  const file = path.join(project, 'app.js');
  const current = await bridge.call({ task_id: randomUUID(), kind: 'file.read', id: randomUUID(),
    body: { workspace: 'w', root: 'computer', anyFolder: true, operation: 'stat', path: file } });
  await call(bridge, { path: file, content: 'export const answer = 3420;\n', version: current.version, directProject: true });
  assert.equal(fs.readFileSync(file, 'utf8'), 'export const answer = 3420;\n');
  await assert.rejects(call(bridge, { path: path.join(base, 'outside.txt'), content: 'x', directProject: true }), /path_not_in_project/);
  await assert.rejects(call(bridge, { path: path.join(project, 'new.txt'), content: 'x' }), /project_write_denied/, 'without the mark the project is changed by patch only');
  await assert.rejects(call(make(false), { path: path.join(project, 'new.txt'), content: 'x', directProject: true }), /project_write_denied/);
});
