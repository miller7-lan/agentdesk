const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const Store = require('../orchestrator/store');
const { Scheduler } = require('../orchestrator/scheduler');
const { WindowsOperations, RemoteFiles } = require('../orchestrator/windows');
const { decodeSnapshot } = require('../orchestrator/test-snapshot');

function setup(t, replies) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(workspace, 'init', '-q');
  fs.writeFileSync(path.join(workspace, 'README.md'), 'base\n');
  git(workspace, 'add', '.');
  git(workspace, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-qm', 'base');
  const head = git(workspace, 'rev-parse', 'HEAD');
  git(dir, 'clone', '-q', '--bare', workspace, path.join(dir, 'mirror.git'));
  const prompts = [];
  const mcps = [];
  const capabilities = new Map();
  const scheduler = new Scheduler({
    config: {
      stateDir: dir, quota: false, acceptance: { mode: 'off' },
      adapters: Object.fromEntries(['codex', 'claude', 'grok'].map((name) => [name, { bin: name, env: {} }])),
      workspaces: { mac: { repository: path.join(dir, 'mirror.git') } },
      mcp: { socket: path.join(dir, 'mcp.sock'), capabilities },
    },
    store: new Store(':memory:'),
    files: { endpoint: {} },
    adapter: async (options) => {
      const { name, prompt, mcp } = options;
      prompts.push(prompt);
      if (mcp) {
        const scope = capabilities.get(mcp.capability);
        mcps.push({ name, runCommands: scope?.runCommands, readAnyFolder: scope?.readAnyFolder });
      }
      const reply = replies.shift();
      if (typeof reply === 'function') return reply(options);
      if (reply instanceof Error) throw reply;
      return { output: reply ?? '' };
    },
  });
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(randomUUID(), { workspace: 'mac', prompt: 'move my desktop project into the repo' }, true);
  task.groupPlan.base = head;
  return { scheduler, task, prompts, mcps, workspace, git, head };
}

test('a lead reply with text around fenced JSON and long questions still becomes questions', async (t) => {
  const long = '你 Mac 桌面上的目录我们这边读不到，也写不进去：' + '说明'.repeat(300);
  const { scheduler, task, prompts, mcps } = setup(t, [
    '我先看了一下仓库。\n```json\n' + JSON.stringify({ questions: [long, '客户端是哪几个？'] }) + '\n```\n以上。',
  ]);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'awaiting_details');
  assert.equal(task.detail, 'plan_questions');
  const round = task.groupPlan.rounds.at(-1);
  assert.equal(round.questions.length, 2);
  assert.ok(round.questions[0].length <= 1200);
  // The lead can read the person's computer while planning, but never run commands there.
  assert.match(prompts[0], /windows_list_locations/);
  assert.deepEqual(mcps, [{ name: 'claude', runCommands: true, readAnyFolder: true }]);
});

test('a reply that cannot be used is sent back to the lead, and only after three tries becomes a question', async (t) => {
  const { scheduler, task, prompts } = setup(t, ['好的，我来规划。', '还是一段话。',
    JSON.stringify({ summary: '按方案修改', steps: [{ id: 'edit', capability: 'implement', prompt: 'do it', dependsOn: [] }] })]);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(prompts.length, 3);
  assert.match(prompts[1], /could not be used/);
  assert.equal(task.state, 'awaiting_approval', 'the third try worked: nobody was asked');
  assert.equal(task.groupPlan.rounds.at(-1).summary, '按方案修改');

  const again = setup(t, ['一段话。', '还是一段话。', '又是一段话。', JSON.stringify({ answer: '好了' })]);
  await again.scheduler.run(again.task, new AbortController().signal);
  assert.equal(again.task.detail, 'plan_failed');
  assert.match(again.task.groupPlan.rounds.at(-1).questions[0], /没能整理成问题或方案/);
  // Answering in the same conversation plans again.
  again.scheduler.updatePlan(again.task, { operation: 'plan_reply', revision: again.task.groupPlan.rounds.at(-1).revision, reply: '重试' });
  await again.scheduler.run(again.task, new AbortController().signal);
  assert.equal(again.task.state, 'completed');
});

test('a CLI error while planning is tried again, and explained to the person only if it repeats', async (t) => {
  const once = setup(t, [new Error('cli_exit_1'), JSON.stringify({ answer: '答案' })]);
  await once.scheduler.run(once.task, new AbortController().signal);
  assert.equal(once.task.state, 'completed');
  const twice = setup(t, [new Error('cli_exit_1'), new Error('cli_exit_1')]);
  await twice.scheduler.run(twice.task, new AbortController().signal);
  assert.equal(twice.task.state, 'awaiting_details');
  assert.match(twice.task.groupPlan.rounds.at(-1).questions[0], /规划出错了：cli_exit_1/);
});

test('a transient snapshot failure resumes the original plan and a persistent failure stays replyable', async (t) => {
  for (const [failures, ready] of [[1, true], [2, true], [2, false], [3, true]]) {
    const { scheduler, task, head, prompts } = setup(t, [JSON.stringify({
      summary: '更新说明', steps: [{ id: 'edit', capability: 'implement', prompt: '更新 README' }],
    })]);
    delete task.groupPlan.base;
    const blocked = failures === 3 || !ready;
    const original = scheduler.adapter;
    scheduler.adapter = async (args) => args.prompt.includes('仅使用只读项目材料') ? (() => {
      assert.equal(args.readonly, true);
      return { output: '待写入 README，现在可以核对格式。' };
    })() : original(args);
    let checks = 0;
    scheduler.projectReadiness = async (_task, _signal, fresh) => {
      if (fresh) checks++;
      return { ready: fresh ? ready : true };
    };
    let reads = 0;
    scheduler.captureProject = async () => {
      reads++;
      if (reads <= failures) throw new Error('project_snapshot_failed');
      task.groupPlan.base = head;
      task.snapshot = { base: head, head };
    };
    await scheduler.run(task, new AbortController().signal);
    assert.equal(reads, ready ? Math.min(failures + 1, 3) : 2);
    assert.equal(checks, failures > 1 ? 1 : 0);
    assert.equal(prompts.length, 1);
    assert.equal(task.state, failures === 3 || !ready ? 'awaiting_details' : 'awaiting_approval');
    if (blocked) {
      const round = task.groupPlan.rounds.at(-1);
      assert.match(round.takeoverReport, /README/);
      assert.ok(round.resumeAt >= task.groupPlan.snapshotRetryAfter);
    }
    if (failures === 3) {
      scheduler.captureProject = async () => { reads++; throw new Error('project_snapshot_failed'); };
      scheduler.updatePlan(task, { operation: 'plan_reply', revision: task.groupPlan.rounds.at(-1).revision, reply: '好了' });
      await scheduler.run(task, new AbortController().signal);
      assert.equal(reads, 4);
      assert.equal(checks, 1);
      assert.equal(task.state, 'awaiting_details');
    }
  }
});

test('a managed group resumes on its own after cooldown and retains the read-only findings', async t => {
  const plan = JSON.stringify({ summary: '更新 README', steps: [{ id: 'edit', capability: 'implement', prompt: '更新 README' }] });
  const { scheduler, task, head } = setup(t, [plan, ({ readonly }) => {
    assert.equal(readonly, true);
    return { output: '已完成只读核对，待写入。' };
  }, plan]);
  let now = Date.now();
  scheduler.now = () => now;
  scheduler.projectReadiness = async () => ({ ready: true });
  let online = false;
  scheduler.captureProject = async () => {
    if (!online) throw new Error('project_snapshot_failed');
    task.groupPlan.base = head;
    task.snapshot = { base: head, head };
  };
  delete task.groupPlan.base;
  const signal = new AbortController().signal;
  await scheduler.run(task, signal);
  const round = task.groupPlan.rounds.at(-1);
  assert.match(round.takeoverReport, /只读核对/);
  scheduler.lastCleanupAt = now;
  scheduler.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(task.state, 'awaiting_details');
  now = round.resumeAt + 1;
  online = true;
  scheduler.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(task.state, 'queued');
  assert.equal(round.resumeAt, undefined);
  await scheduler.run(task, signal);
  assert.equal(task.state, 'awaiting_approval');
  assert.equal(task.groupPlan.rounds[0].takeoverReport, '已完成只读核对，待写入。');
});

test('a new group pins the working project, resumes a stalled writer and checks the version on apply', async (t) => {
  let writerModel;
  const content = (cwd, name) => fs.readFileSync(path.join(cwd, name), 'utf8').replace(/\r\n/g, '\n');
  const { scheduler, task, workspace, git, head, mcps } = setup(t, [
    ({ cwd, prompt }) => {
      // The lead reads the project on the person's computer, like a single chat: no copy in its folder.
      assert.equal(fs.existsSync(path.join(cwd, 'README.md')), false);
      assert.match(prompt, /on_computer/);
      return { output: JSON.stringify({ summary: '修改项目', steps: [
        { id: 'edit', capability: 'implement', prompt: 'edit readme' },
      ] }) };
    },
    ({ cwd, model, onSession }) => {
      // The plan changes files: the writer works on the snapshot taken for it.
      assert.equal(content(cwd, 'README.md'), 'working\n');
      assert.equal(content(cwd, '加入.txt'), 'new\n');
      // New files come along unless .gitignore excludes them; secret-looking files never do.
      assert.equal(content(cwd, 'private.txt'), 'untracked\n');
      assert.equal(fs.existsSync(path.join(cwd, 'build.log')), false);
      assert.equal(fs.existsSync(path.join(cwd, '.env')), false);
      writerModel = model;
      fs.writeFileSync(path.join(cwd, 'README.md'), 'working\nagent\n');
      onSession('writer-session');
      throw new Error('cli_stalled: quiet');
    },
    ({ cwd, model, session, prompt }) => {
      assert.equal(session, 'writer-session');
      assert.equal(model, writerModel);
      assert.equal(fs.readFileSync(path.join(cwd, 'README.md'), 'utf8'), 'working\nagent\n');
      assert.match(prompt, /Continue only unfinished work/);
      return { output: 'done' };
    },
  ]);
  delete task.groupPlan.base;
  const readme = path.join(workspace, 'README.md');
  fs.writeFileSync(readme, 'staged\n');
  git(workspace, 'add', 'README.md');
  fs.writeFileSync(readme, 'working\n');
  fs.writeFileSync(path.join(workspace, '加入.txt'), 'new\n');
  git(workspace, 'add', '-N', '加入.txt');
  fs.writeFileSync(path.join(workspace, 'private.txt'), 'untracked\n');
  fs.writeFileSync(path.join(workspace, '.git', 'info', 'exclude'), 'build.log\n');
  fs.writeFileSync(path.join(workspace, 'build.log'), 'ignored\n');
  fs.writeFileSync(path.join(workspace, '.env'), 'TOKEN=secret\n');
  const bridge = new WindowsOperations({ store: scheduler.store,
    config: { stateDir: path.join(path.dirname(workspace), 'bridge'), workspaces: { mac: { root: workspace, write: true } } } });
  scheduler.files = new RemoteFiles({ request: (_route, taskId, kind, body, _timeout, requestId) =>
    bridge.call({ task_id: taskId, kind, body, id: requestId }) });
  const signal = new AbortController().signal;
  await scheduler.run(task, signal);
  assert.equal(task.state, 'awaiting_approval', JSON.stringify(task.groupPlan.rounds.at(-1)));
  assert.equal(task.snapshot.head, head);
  assert.deepEqual(task.snapshotSkipped, ['.env']);
  assert.notEqual(task.snapshot.base, head);
  scheduler.approveRound(task, task.groupPlan.rounds.at(-1));
  await scheduler.run(task, signal);
  // Only the lead's planning had the (read, outside the project) tools; the writer worked on the snapshot alone.
  assert.deepEqual(mcps.map((entry) => entry.name), ['claude']);
  assert.equal(task.steps[0].state, 'completed');
  assert.equal(task.steps[0].attempts, 2);
  const checkpoint = task.steps[0].checkpoint;
  assert.equal(checkpoint.base, task.snapshot.base);
  assert.equal(checkpoint.head, task.snapshot.base);
  assert.equal(checkpoint.session, 'writer-session');
  assert.deepEqual(checkpoint.changedFiles, ['README.md']);
  assert.match(checkpoint.trackedDiffHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(task.cliCalls.filter((call) => call.stepId === 'edit').map((call) => [call.result, call.resumed]), [
    ['failed', false], ['completed', true],
  ]);
  assert.equal(task.detail, 'patches_ready');
  assert.equal(fs.readFileSync(readme, 'utf8'), 'working\n');
  const delta = fs.readFileSync(path.join(scheduler.config.stateDir, 'worktrees', task.id, 'edit.patch'));
  fs.appendFileSync(readme, 'changed after planning\n');
  await assert.rejects(scheduler.files.patch('unused', task.id, 'mac', task.snapshot.head,
    delta, randomUUID(), signal, task.snapshot.version), /plan_workspace_changed/);
  assert.equal(fs.readFileSync(readme, 'utf8'), 'working\nchanged after planning\n');
  fs.writeFileSync(readme, 'working\n');
  await scheduler.apply(task);
  assert.equal(task.state, 'completed');
  assert.equal(content(workspace, 'README.md'), 'working\nagent\n');
  assert.equal(git(workspace, 'show', ':README.md'), 'staged');
  assert.equal(fs.readFileSync(path.join(workspace, 'private.txt'), 'utf8'), 'untracked\n');
});

test('restart keeps an interrupted local operation for verification and never queues it again', async (t) => {
  const { scheduler, task, head } = setup(t, []);
  task.state = 'running';
  task.snapshot = { base: head };
  task.steps = [{ id: 'edit', role: 'codex', capability: 'implement', write: true, localTools: 'commands',
    state: 'running', session: 'original-session' }];
  task.cliCalls = [{
    id: randomUUID(), stepId: 'edit', provider: 'codex', result: 'running', startedAt: '2026-11-20T00:00:00Z',
  }];
  scheduler.store.put('tasks', task.id, task);
  const restarted = new Scheduler({ config: scheduler.config, store: scheduler.store, files: scheduler.files });
  const restored = restarted.tasks.get(task.id);
  assert.equal(restored.state, 'needs_review');
  assert.equal(restored.detail, 'local_operation_unknown');
  assert.equal(restored.steps[0].session, 'original-session');
  assert.equal(restored.cliCalls[0].result, 'interrupted');
  assert.equal(restored.cliCalls[0].failureCode, 'service_restarted');
  assert.equal(restored.cliCalls[0].endedAt, undefined);
  await assert.rejects(restarted.apply(restored), /patch_not_applicable/);
});

test('acceptance rework keeps the original writer session for a fixed snapshot', (t) => {
  const { scheduler, task, head } = setup(t, []);
  task.snapshot = { base: head };
  task.steps = [{ id: 'edit', role: 'codex', capability: 'implement', write: true,
    paths: ['README.md'], state: 'completed', session: 'writer-1' }];
  assert.equal(scheduler.appendRework(task, { summary: 'fix the failure' }), 'rework');
  assert.equal(task.steps[1].role, 'codex');
  assert.equal(task.steps[1].reworkOf, 'edit');
  assert.equal(task.steps[1].session, 'writer-1');
});

test('a group builds an isolated Windows project and syncs only the first repair before applying', async (t) => {
  const compiler = process.platform === 'win32' && path.join(process.env.SystemRoot,
    'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const compileExe = Boolean(compiler && fs.existsSync(compiler));
  const artifactName = compileExe ? 'build.exe' : 'build.bin';
  const { scheduler, task, workspace, git } = setup(t, [
    JSON.stringify({ summary: 'build it', steps: [{ id: 'edit', capability: 'implement', prompt: 'edit source' }] }),
    ({ cwd, onSession }) => {
      fs.writeFileSync(path.join(cwd, 'marker.txt'), 'FAIL');
      fs.writeFileSync(path.join(cwd, 'payload.bin'), Buffer.from([0, 1, 2, 255]));
      if (compileExe) fs.writeFileSync(path.join(cwd, 'Program.cs'), 'invalid C#');
      onSession('build-writer');
      return { output: 'first draft' };
    },
    ({ cwd, session, prompt }) => {
      assert.equal(session, 'build-writer');
      assert.match(prompt, /Windows test failed/);
      fs.writeFileSync(path.join(cwd, 'marker.txt'), 'PASS');
      if (compileExe) fs.writeFileSync(path.join(cwd, 'Program.cs'),
        'class Program { static void Main() { System.Console.WriteLine("ISOLATED_EXE_OK"); } }');
      return { output: 'repaired' };
    },
    ({ name, prompt }) => {
      assert.equal(name, 'claude');
      assert.match(prompt, /"windowsBuild":/);
      assert.match(prompt, /"code":0/);
      return { output: JSON.stringify({ verdict: 'accept', summary: 'verified', findings: [] }) };
    },
  ]);
  const stateDir = path.join(path.dirname(workspace), 'bridge-state');
  fs.mkdirSync(stateDir);
  delete task.groupPlan.base;
  task.command = 'compile-fixture';
  scheduler.config.workspaces.mac.isolatedTests = [task.command];
  const spec = {
    runner: compileExe ? [process.execPath, '-e', [
      "const {spawnSync}=require('node:child_process'), path=require('node:path');",
      "const build=spawnSync(process.argv[1],['/nologo','/out:build.exe','Program.cs'],{stdio:'inherit'});",
      "if(build.status!==0)process.exit(build.status||1);",
      "const app=spawnSync(path.resolve('build.exe'),[],{encoding:'utf8'});",
      "if(app.status!==0||app.stdout.trim()!=='ISOLATED_EXE_OK')process.exit(2);",
      "console.log(app.stdout.trim());",
    ].join('\n'), compiler] :
      [process.execPath, '-e', "const fs=require('node:fs'); if(fs.readFileSync('marker.txt','utf8')!=='PASS')process.exit(3); fs.writeFileSync('build.bin',fs.readFileSync('payload.bin'));"],
    artifacts: [artifactName],
  };
  const bridge = new WindowsOperations({ store: scheduler.store,
    config: { stateDir, workspaces: { mac: { root: workspace, write: true, isolatedCommands: { [task.command]: spec } } } } });
  const tested = [];
  const syncs = [];
  scheduler.files = new RemoteFiles({ request: async (_route, taskId, kind, body, _timeout, requestId) => {
    if (body.operation === 'isolated_test_sync') syncs.push(decodeSnapshot(fs.readFileSync(bridge.streamPath(body.stream_id))));
    if (body.operation === 'run_isolated_test') tested.push(body.version);
    return bridge.call({ task_id: taskId, kind, body, message_id: requestId });
  } });
  const signal = new AbortController().signal;
  await scheduler.run(task, signal);
  assert.equal(task.state, 'awaiting_approval', JSON.stringify(task.groupPlan.rounds.at(-1)));
  scheduler.approveRound(task, task.groupPlan.rounds.at(-1));
  await scheduler.run(task, signal);
  assert.equal(task.detail, 'patches_ready');
  assert.equal(task.acceptance.verdict, 'accept');
  assert.equal(tested.length, 2);
  assert.equal(syncs[0].previous, null);
  assert.equal(syncs[1].previous, tested[0]);
  assert.deepEqual([...syncs[1].files.keys()], compileExe ? ['Program.cs', 'marker.txt'] : ['marker.txt']);
  assert.equal(task.isolatedTest.version, tested[1]);
  const [artifact] = task.isolatedTest.artifacts;
  const artifactRef = 'build:' + artifact.stream_id;
  const control = (body) => scheduler.control({ task_id: task.id, kind: 'task.status', body }, 'admin');
  assert.equal(control({ operation: 'task_artifacts', artifact: artifactRef }).version, tested[1]);
  assert.equal((await control({ operation: 'task_artifacts', artifact: artifactRef, offset: 0 })).offset, 0);
  const bytes = await scheduler.files.download('fixture', task.id, { operation: 'artifact', ...artifact }, signal);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
  if (compileExe) {
    assert.equal(bytes.subarray(0, 2).toString(), 'MZ');
    assert.equal(bytes.subarray(bytes.readUInt32LE(60), bytes.readUInt32LE(60) + 4).toString(), 'PE\0\0');
    assert.match(task.isolatedTest.stdout, /ISOLATED_EXE_OK/);
    t.diagnostic('Windows C# compiler produced a verified native executable');
  } else assert.deepEqual(bytes, Buffer.from([0, 1, 2, 255]));
  assert.equal(fs.existsSync(path.join(workspace, 'marker.txt')), false);
  assert.equal(git(workspace, 'status', '--porcelain'), '');
  await scheduler.apply(task);
  assert.equal(task.state, 'completed');
  assert.equal(fs.readFileSync(path.join(workspace, 'marker.txt'), 'utf8'), 'PASS');
  assert.equal(tested.length, 2);
  assert.equal(fs.existsSync(path.join(workspace, artifactName)), false);
});

test('a local commit VPS2 does not have yet is brought over from the Bridge as a bundle, without a manual push', async (t) => {
  const { scheduler, task, workspace, git } = setup(t, [
    // A plan that changes files takes the snapshot, which brings the local commit along.
    () => ({ output: JSON.stringify({ summary: '改', steps: [{ id: 'edit', capability: 'implement', prompt: 'edit' }] }) }),
  ]);
  delete task.groupPlan.base;
  fs.writeFileSync(path.join(workspace, 'only-local.txt'), 'committed here\n');
  git(workspace, 'add', 'only-local.txt');
  git(workspace, '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-qm', 'local only');
  const local = git(workspace, 'rev-parse', 'HEAD');
  const bridge = new WindowsOperations({ store: scheduler.store,
    config: { stateDir: path.join(path.dirname(workspace), 'bridge'), workspaces: { mac: { root: workspace, write: true } } } });
  scheduler.files = new RemoteFiles({ request: (_route, taskId, kind, body, _timeout, requestId) =>
    bridge.call({ task_id: taskId, kind, body, id: requestId }) });
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.snapshot.head, local);
  assert.equal(task.state, 'awaiting_approval');
  assert.ok(scheduler.store.events(task.id).some((event) => String(event.detail).startsWith('mirror_synced:' + local.slice(0, 12))));
});

test('群聊在已启用的盘符交付，返工继承权限并校验写入回执', async (t) => {
  const { scheduler, task } = setup(t, []);
  scheduler.config.workspaces.mac.groupLocalDrives = ['C', 'D'];
  scheduler.config.workspaces.mac.deliveryDesktop = 'C:/Users/test/Desktop';
  task.snapshot = { base: 'snapshot' };
  for (const drive of ['C', 'D']) {
    const target = drive + ':/Reports/results.md';
    task.prompt = '把报告写入 ' + target;
    const step = { id: 'report', write: true, role: 'codex', capability: 'implement', prompt: task.prompt, fileIntent: { action: 'write', quote: task.prompt, target: { root: 'absolute', path: target } } };
    scheduler.bindLocalAccess(task, step);
    assert.equal(step.localTools, 'files');
    assert.deepEqual(step.localDrives, ['C', 'D']);
    assert.equal(step.deliveryTarget, path.win32.normalize(target));
    await scheduler.collectDeliveries(task, step);
    assert.match(step.writeFailure, /missing_delivery_receipt/);
    const dir = path.join(scheduler.config.stateDir, 'logs', task.id);
    fs.mkdirSync(dir, { recursive: true });
    const receipt = { operation: 'write', root: 'computer', path: step.deliveryTarget, ok: true };
    fs.writeFileSync(path.join(dir, 'report.receipts.jsonl'), JSON.stringify(receipt));
    await scheduler.collectDeliveries(task, step);
    assert.equal(step.writeFailure, undefined);
    task.steps = [step];
    scheduler.appendRework(task, { summary: '补充验收结果' });
    assert.equal(task.steps[1].deliveryTarget, step.deliveryTarget);
    assert.deepEqual(task.steps[1].localDrives, step.localDrives);
  }
  for (const suffix of ['', '\n\n（上一次没完成：desktop_delivery_outside_request。请组长换个办法重新安排。）']) {
    task.prompt = '找5个不同领域的文章的网站，写出md放在桌上' + suffix;
    const report = { prompt: '交付文档', fileIntent: { action: 'write', quote: '写出md放在桌上', target: { root: 'desktop', path: '文章网站（终稿）.md' } }, write: true };
    scheduler.bindLocalAccess(task, report);
    assert.equal(report.deliveryTarget, path.win32.normalize('C:/Users/test/Desktop/文章网站（终稿）.md'));
  }
  task.prompt = '桌面有参考资料，结论只发群里';
  const chat = { write: false, fileIntent: { action: 'chat', quote: '结论只发群里' } };
  scheduler.bindLocalAccess(task, chat);
  assert.equal(chat.localTools, undefined);
  const source = { write: false, fileIntent: { action: 'read', quote: '桌面有参考资料', target: { root: 'desktop', path: '' } } };
  scheduler.bindLocalAccess(task, source);
  assert.equal(source.localTools, 'files');
  assert.equal(source.deliveryTarget, undefined);
  assert.throws(() => scheduler.bindLocalAccess(task, { write: true, desktopOutput: '报告.md' }), /requires_file_intent/);
  assert.throws(() => scheduler.bindLocalAccess(task, { write: true, fileIntent: { action: 'write', quote: '虚构的授权', target: { root: 'desktop', path: '报告.md' } } }), /source/);
  task.groupPlan.rounds.push({ reply: '位置改成 D:/资料，文件名不变' });
  const revised = { write: true, fileIntent: { action: 'write', quote: '位置改成 D:/资料', target: { root: 'absolute', path: 'D:/资料/文章网站（终稿）.md' } } };
  scheduler.bindLocalAccess(task, revised);
  assert.equal(revised.deliveryTarget, path.win32.normalize('D:/资料/文章网站（终稿）.md'));
  const repo = { prompt: '修改工作树里的源代码', write: true };
  scheduler.bindLocalAccess(task, repo);
  assert.equal(repo.localTools, undefined);
});

test('group delivery reconciles the Bridge journal without repeating a mutation', async (t) => {
  const { scheduler, task } = setup(t, []);
  const step = { id: 'delivery', deliveryTarget: 'D:/REPORT.md' };
  const dir = path.join(scheduler.config.stateDir, 'logs', task.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'delivery.receipts.jsonl');
  const pending = { requestId: 'request', index: 0, phase: 'pending', operation: 'write', root: 'computer', path: 'd:/report.md', ok: false };
  fs.writeFileSync(file, JSON.stringify(pending) + '\n');
  scheduler.files.call = async (_route, _task, kind, body) => {
    assert.equal(kind, 'task.status');
    assert.equal(body.request_id, 'request');
    return { state: 'finished', kind: 'result', outcome: { value: { version: 'v' } } };
  };
  await scheduler.collectDeliveries(task, step);
  assert.equal(step.writeFailure, undefined);
  scheduler.files.call = () => assert.fail('already reconciled');
  await scheduler.collectDeliveries(task, step);
  assert.equal(step.deliveries.length, 1);
  fs.appendFileSync(file, JSON.stringify({ operation: 'move', path: 'D:/a', destination: 'D:/b', ok: false, error: 'version_conflict' }) + '\n');
  await scheduler.collectDeliveries(task, step);
  assert.match(step.writeFailure, /version_conflict/);
});

test('a single lead turn records a quoted source and a resolved destination in the plan', async (t) => {
  const request = '做成一份文档搁我平常放快捷方式的地方，名字用周报（终稿）.md';
  const { scheduler, task, head, prompts } = setup(t, [({ prompt }) => {
    assert.ok(prompt.includes(request));
    assert.ok(prompt.includes('fileIntent'));
    return { output: JSON.stringify({ summary: '整理文档并保存', steps: [{ id: 'report', capability: 'implement',
      prompt: '整理报告并交付', fileIntent: { action: 'write', quote: '搁我平常放快捷方式的地方',
        target: { root: 'desktop', path: '周报（终稿）.md' } } }] }) };
  }]);
  task.prompt = request;
  task.snapshot = { base: head, head };
  scheduler.config.workspaces.mac.deliveryDesktop = 'C:/Users/test/Desktop';
  await scheduler.run(task, new AbortController().signal);
  assert.equal(prompts.length, 1);
  assert.equal(task.state, 'awaiting_approval');
  const round = task.groupPlan.rounds.at(-1);
  assert.ok(round.summary.includes(path.win32.normalize('C:/Users/test/Desktop/周报（终稿）.md')));
  assert.equal(round.steps[0].fileIntent.quote, '搁我平常放快捷方式的地方');
});

test('a step the lead gave to a member out of quota moves to another member without the model meant for the first', async (t) => {
  const { scheduler, task } = setup(t, [JSON.stringify({ summary: '读文件，再写总结', steps: [
    { id: 'read', capability: 'scout', role: 'grok', model: 'not-a-grok-model', prompt: 'read the files', dependsOn: [] },
    { id: 'write', capability: 'implement', role: 'codex', model: 'gpt-6.2-sol', effort: 'low', prompt: 'write the summary', dependsOn: ['read'] },
  ] })]);
  scheduler.config.adapters.codex.profiles = { defaultModel: 'gpt-6.2-sol', models: { 'gpt-6.2-sol': { label: 'GPT-6.2-Sol', strengths: 'x', billing: 'subscription' } } };
  // Codex is out of quota (2026-12-02: 96 % of five hours), so the scheduler hands its step to someone else.
  const allows = scheduler.router.quotaAllows.bind(scheduler.router);
  scheduler.router.quotaAllows = (role, ...rest) => role !== 'codex' && allows(role, ...rest);
  await scheduler.run(task, new AbortController().signal);
  assert.equal(task.state, 'awaiting_approval', task.detail);
  const planned = task.groupPlan.rounds.at(-1).steps;
  const write = planned.find((step) => step.id === 'write');
  assert.notEqual(write.role, 'codex');
  assert.notEqual(write.model, 'gpt-6.2-sol');
  assert.equal(write.effort, undefined);
  // A model the named member does not have is dropped instead of failing the plan.
  const read = planned.find((step) => step.id === 'read');
  assert.equal(read.role, 'grok');
  assert.notEqual(read.model, 'not-a-grok-model');
});

test('the earlier try told to the lead says where it failed: VPS2 errors and plan checks are not the person’s computer', () => {
  const attempt = (detail, steps = []) => Scheduler.prototype.previousAttempt.call({}, { state: 'failed', detail, steps });
  const vps = attempt('spawn git ENOENT');
  assert.match(vps.where, /VPS2/);
  assert.match(vps.meaning, /VPS2/);
  assert.doesNotMatch(vps.meaning, /没装 Git/);
  const plan = attempt('invalid_plan');
  assert.equal(plan.where, undefined);
  assert.match(plan.meaning, /没通过主控的检查/);
  assert.doesNotMatch(plan.meaning, /读取本机项目/);
  // The Bridge's own project problems keep their explanation.
  assert.match(attempt('project_not_git').meaning, /还不是 Git 仓库/);
  // A step that failed is the member's problem, not a VPS2 system error.
  assert.equal(attempt('spawn git ENOENT', [{ id: 's', role: 'codex', state: 'failed', error: 'x' }]).where, undefined);
});

test('restart queues again a step that acted on the computer only in its own local copy; anything else stays for verification', async (t) => {
  const { scheduler, task, head } = setup(t, []);
  task.state = 'running';
  task.snapshot = { base: head };
  task.steps = [
    { id: 'copy', role: 'codex', capability: 'implement', write: true, localTools: 'commands', state: 'running', localActs: ['copy'], dependsOn: [] },
    { id: 'nothing', role: 'grok', capability: 'implement', write: true, localTools: 'commands', state: 'running', localActs: [], dependsOn: [] },
  ];
  scheduler.store.put('tasks', task.id, task);
  let restored = new Scheduler({ config: scheduler.config, store: scheduler.store, files: scheduler.files }).tasks.get(task.id);
  assert.equal(restored.state, 'queued');
  assert.deepEqual(restored.steps.map((step) => step.state), ['queued', 'queued']);

  task.state = 'running';
  task.steps = [{ id: 'live', role: 'codex', capability: 'implement', write: true, localTools: 'commands', state: 'running', localActs: ['copy', 'live'], dependsOn: [] }];
  scheduler.store.put('tasks', task.id, task);
  restored = new Scheduler({ config: scheduler.config, store: scheduler.store, files: scheduler.files }).tasks.get(task.id);
  assert.equal(restored.state, 'needs_review');
  assert.equal(restored.steps[0].error, 'local_operation_unknown');
});

test('noteLocalAct: a command in the copy, in the live project, and changes; reads are not noted', (t) => {
  const { scheduler, task } = setup(t, []);
  task.steps = [{ id: 's', role: 'codex', capability: 'implement', state: 'running', localActs: [] }];
  scheduler.tasks.set(task.id, task);
  const scope = { taskId: task.id, stepId: 's', localCopy: true };
  scheduler.noteLocalAct(scope, { operation: 'read' });
  scheduler.noteLocalAct(scope, { operation: 'desktop', tool: 'desktop_screenshot' });
  scheduler.noteLocalAct(scope, { operation: 'shell' });
  scheduler.noteLocalAct(scope, { operation: 'shell' });
  assert.deepEqual(task.steps[0].localActs, ['copy']);
  scheduler.noteLocalAct({ ...scope, localCopy: false }, { operation: 'shell' });
  scheduler.noteLocalAct(scope, { operation: 'write' });
  assert.deepEqual(task.steps[0].localActs, ['copy', 'live', 'change']);
});
