// GROUP-SSH-BRANCHES §3.4 step 5, §5: verification on the person's computer (group-verify.js), the report over the app's
// own SSH connection (group-transfer.js group-verify) and what the scheduler does with it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PassThrough } = require('node:stream');
const G = require('../group-git');
const V = require('../group-verify');
const T = require('../orchestrator/group-transfer');
const { localVerifyOf } = require('../orchestrator/review');

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'P', GIT_AUTHOR_EMAIL: 'p@x', GIT_COMMITTER_NAME: 'P', GIT_COMMITTER_EMAIL: 'p@x' };
const run = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
const write = (root, file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };

test('the verification environment carries no tokens', () => {
  const env = V.cleanEnv({ PATH: '/bin', HOME: '/h', GITHUB_TOKEN: 'x', OPENAI_API_KEY: 'x', AWS_SECRET_ACCESS_KEY: 'x', NPM_AUTH: 'x',
    SSH_AUTH_SOCK: '/s', AGENTDESK_DEVICE: 'mac', DB_PASSWORD: 'x', LANG: 'C' });
  assert.deepEqual(Object.keys(env).sort(), ['AGENTDESK_VERIFY', 'CI', 'HOME', 'LANG', 'PATH']);
});

test('the Mac sandbox profile hides key and credential locations', () => {
  const profile = V.macProfile('/Users/p', ['/Users/p/Library/Application Support/AgentDesk']);
  for (const hidden of ['/Users/p/.ssh', '/Users/p/.aws', '/Users/p/Library/Keychains', '/Users/p/Library/Application Support/AgentDesk'])
    assert.match(profile, new RegExp('\\(subpath "' + hidden.replace(/[.]/g, '\\.') + '"\\)'));
  assert.match(profile, /\(literal "\/Users\/p\/\.npmrc"\)/);
  assert.match(profile, /^\(version 1\)\n\(allow default\)/);
  assert.equal(V.macProfile('/a"b').includes('"/a\\"b/.ssh"'), true);
});

test('the lead says whether to verify locally', () => {
  assert.deepEqual(localVerifyOf('ok\n```json\n{"verdict":"accept","summary":"s","findings":[],"localVerify":true,"localVerifyReason":"改了打包脚本"}\n```'),
    { needed: true, reason: '改了打包脚本' });
  assert.equal(localVerifyOf('```json\n{"verdict":"accept","summary":"s","findings":[]}\n```'), null);
  assert.deepEqual(localVerifyOf('```json\n{"verdict":"accept","localVerify":false}\n```'), { needed: false });
});

test('the result is verified on a separate copy; the project folder is not touched', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-home-'));
  run(root, 'init', '-q', '-b', 'main');
  write(root, '.gitignore', 'node_modules/\n');
  write(root, 'a.txt', 'one\n');
  run(root, 'add', '-A'); run(root, 'commit', '-q', '-m', 'init');
  write(root, 'a.txt', 'one\nmine\n');   // uncommitted work of the person
  await G.startSnapshot(root, 'tv');
  const startBundle = path.join(home, 'start.bundle');
  await G.bundleStart(root, 'tv', startBundle);
  // VPS2: a member adds check.txt on agentdesk/result/tv
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-sb-'));
  run(repo, 'init', '-q', '--bare');
  run(repo, 'fetch', '-q', startBundle, 'refs/agentdesk/start/tv:refs/agentdesk/start/tv');
  const work = path.join(repo, 'w');
  run(repo, 'worktree', 'add', '-q', '-b', 'agentdesk/result/tv', work, 'refs/agentdesk/start/tv');
  write(work, 'check.txt', 'ok\n');
  run(work, 'add', '-A'); run(work, 'commit', '-q', '-m', 'member');
  const bundle = path.join(repo, 'result.bundle');
  run(repo, 'bundle', 'create', '-q', bundle, 'refs/heads/agentdesk/result/tv', '^refs/agentdesk/start/tv');
  const statusBefore = run(root, 'status', '--porcelain');
  const branchesBefore = run(root, 'branch', '--list');

  const prepared = await V.prepareCopy({ root, taskId: 'tv', bundle, home, projectName: 'My/Proj' });
  assert.equal(prepared.copy, V.copyDir(home, 'My/Proj', fs.realpathSync(root)));
  assert.equal(fs.readFileSync(path.join(prepared.cwd, 'check.txt'), 'utf8'), 'ok\n');
  assert.equal(fs.readFileSync(path.join(prepared.cwd, 'a.txt'), 'utf8'), 'one\nmine\n');   // the start snapshot, with uncommitted work
  fs.mkdirSync(path.join(prepared.cwd, 'node_modules'));
  write(prepared.cwd, 'node_modules/kept.js', '1');
  write(prepared.cwd, 'build.out', 'x');

  const out = [];
  const passed = await V.runVerify({ command: 'test -f check.txt && echo "token=${GITHUB_TOKEN:-none}"', cwd: prepared.cwd, platform: 'linux',
    env: { ...process.env, GITHUB_TOKEN: 'secret' }, onOutput: (text) => out.push(text) });
  assert.equal(passed.code, 0);
  assert.match(passed.output, /token=none/);
  assert.match(out.join(''), /token=none/);
  const failed = await V.runVerify({ command: 'echo boom >&2; exit 3', cwd: prepared.cwd, platform: 'linux' });
  assert.equal(failed.code, 3);
  assert.match(failed.output, /boom/);
  const slow = await V.runVerify({ command: 'sleep 5', cwd: prepared.cwd, platform: 'linux', timeoutMs: 200 });
  assert.equal(slow.error, 'timeout');
  assert.equal(slow.code, null);
  const controller = new AbortController();
  const cancelled = V.runVerify({ command: 'sleep 5', cwd: prepared.cwd, platform: 'linux', signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  assert.equal((await cancelled).error, 'cancelled');

  await V.cleanCopy(prepared.copy);
  assert.equal(fs.existsSync(path.join(prepared.cwd, 'build.out')), false);
  assert.equal(fs.existsSync(path.join(prepared.cwd, 'node_modules', 'kept.js')), true);   // dependencies stay for next time
  // A second run reuses the copy.
  const again = await V.prepareCopy({ root, taskId: 'tv', bundle, home, projectName: 'My/Proj' });
  assert.equal(again.copy, prepared.copy);
  assert.equal(fs.existsSync(path.join(again.cwd, 'node_modules', 'kept.js')), true);

  assert.equal(run(root, 'status', '--porcelain'), statusBefore);
  assert.equal(run(root, 'branch', '--list'), branchesBefore);
  assert.equal(run(root, 'worktree', 'list').split('\n').length, 1);
});

test('the verification report reaches VPS2 over the app\'s own connection', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-state-'));
  const readConfig = () => ({ workspaces: { 'mac-5': { sshBridge: 'mac', repository: path.join(state, 'repo') } } });
  assert.throws(() => T.parse('group-verify mac-5 t1 999999999', 'mac', readConfig), /group_request_invalid/);
  assert.throws(() => T.parse('group-put mac-5 t1 10 verify=maybe', 'mac', readConfig), /group_request_invalid/);
  assert.equal(T.parse('group-put mac-5 t1 10 verify=always', 'mac', readConfig).verify, 'always');
  assert.equal(T.parse('group-put mac-5 t1 10', 'mac', readConfig).verify, undefined);
  assert.throws(() => T.parse('group-verify mac-5 t1 10', 'win', readConfig), /group_workspace_not_allowed/);

  const send = async (report) => {
    const body = Buffer.from(JSON.stringify(report));
    const input = new PassThrough();
    const output = new PassThrough();
    let code = 0; let err = '';
    const done = T.main({ original: 'group-verify mac-5 t1 ' + body.length, device: 'mac', state, input, output, readConfig,
      exit: (value) => { code = value; }, stderr: { write: (text) => { err += text; } } });
    input.end(body);
    await done;
    return { code, err };
  };
  const commit = 'a'.repeat(40);
  assert.deepEqual(await send({ commit, code: 1, command: 'npm test', output: 'x'.repeat(20000), durationMs: 5, platform: 'darwin', extra: 1 }), { code: 0, err: '' });
  const kept = JSON.parse(fs.readFileSync(T.verifyFile(state, 'mac-5', 't1'), 'utf8'));
  assert.equal(kept.output.length, 16000);
  assert.equal(kept.extra, undefined);
  assert.equal(kept.platform, 'darwin');
  assert.equal((await send({ commit: 'nope', code: 0 })).err, 'verify_report_invalid\n');
});

// VPS2 end to end: the result waits for the person's computer, a failed verification goes back to a member with the
// output, the next result is verified again; a second failure stops for the person.
test('scheduler: verify_pending → failed report → rework → verify again → merge_ready', { skip: process.platform === 'win32' }, async (t) => {
  const Store = require('../orchestrator/store');
  const { Scheduler } = require('../orchestrator/scheduler');
  const { randomUUID } = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gv-sch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  run(project, 'init', '-q', '-b', 'main');
  write(project, 'README.md', 'base\n');
  run(project, 'add', '-A'); run(project, 'commit', '-q', '-m', 'base');
  const id = randomUUID();
  const state = path.join(dir, 'state');
  const repository = path.join(state, 'repos', 'mac.git');
  await G.startSnapshot(project, id);
  const bundle = path.join(dir, 'start.bundle');
  await G.bundleStart(project, id, bundle);
  T.importBundle(repository, id, bundle);
  fs.mkdirSync(T.spoolFor(state, 'mac'), { recursive: true });
  fs.writeFileSync(T.startMetaFile(state, 'mac', id), JSON.stringify({ verify: 'always' }));

  const prompts = [];
  const replies = [
    JSON.stringify({ summary: '改 README', steps: [{ id: 'edit', capability: 'implement', prompt: '在 README.md 末尾加一行 AI', dependsOn: [] }] }),
    ({ cwd }) => { fs.appendFileSync(path.join(cwd, 'README.md'), 'AI\n'); return { output: '加了。' }; },
    ({ cwd, prompt }) => { prompts.push(prompt); fs.appendFileSync(path.join(cwd, 'README.md'), 'fixed\n'); return { output: '修好了。' }; },
  ];
  const scheduler = new Scheduler({
    config: {
      stateDir: state, quota: false, acceptance: { mode: 'off' }, groupFeatures: { sandboxBranches: true },
      adapters: Object.fromEntries(['codex', 'claude', 'grok'].map((name) => [name, { bin: name, env: {} }])),
      workspaces: { mac: { repository, sshBridge: 'mac' } },
      mcp: { socket: path.join(dir, 'mcp.sock'), capabilities: new Map() },
    },
    store: new Store(':memory:'),
    files: { endpoint: {}, call: async (...args) => { throw new Error('bridge_called:' + JSON.stringify(args[3]?.operation)); },
      download: async () => { throw new Error('bridge_called'); } },
    adapter: async (options) => { const reply = replies.shift(); return typeof reply === 'function' ? reply(options) : { output: reply ?? '' }; },
  });
  scheduler.pump = () => {};
  t.after(() => scheduler.store.close());
  const task = scheduler.submit(id, { workspace: 'mac', prompt: '在 README 加一行 AI' }, true);
  const signal = new AbortController().signal;
  await scheduler.run(task, signal);
  if (task.state === 'awaiting_approval') { scheduler.approveRound(task, task.groupPlan.rounds.at(-1)); await scheduler.run(task, signal); }
  assert.equal(task.verify.policy, 'always');
  assert.equal(task.detail, 'verify_pending');
  assert.equal(task.verification.commit, task.result.commit);
  await assert.rejects(scheduler.apply(task), /patch_not_applicable/);   // no merging before verification

  const report = (code) => fs.writeFileSync(T.verifyFile(state, 'mac', id), JSON.stringify({ commit: task.verification.commit, code,
    command: 'npm test', output: code ? 'FAIL test/readme.test.js expected fixed' : 'ok', durationMs: 9, platform: 'darwin' }));
  // A report for another result is ignored.
  fs.writeFileSync(T.verifyFile(state, 'mac', id), JSON.stringify({ commit: 'b'.repeat(40), code: 0, command: 'npm test' }));
  await scheduler.collectVerifyReports();
  assert.equal(task.detail, 'verify_pending');
  report(1);
  await scheduler.collectVerifyReports();
  assert.equal(fs.existsSync(T.verifyFile(state, 'mac', id)), false);
  assert.equal(task.state, 'queued');
  assert.equal(task.detail, 'verify_rework');
  assert.equal(task.verification.state, 'failed');
  const firstCommit = task.result.commit;
  await scheduler.run(task, signal);
  assert.match(prompts[0], /npm test[\s\S]*Mac[\s\S]*expected fixed/);
  assert.equal(task.detail, 'verify_pending');
  assert.equal(task.verification.round, 2);
  assert.notEqual(task.result.commit, firstCommit);
  report(0);
  await scheduler.collectVerifyReports();
  assert.equal(task.detail, 'merge_ready');
  assert.equal(task.verification.state, 'passed');
  const resultBundle = T.resultFile(state, 'mac', id);
  await G.mergeBack(project, { taskId: id, title: 't', branch: 'main', bundle: resultBundle });
  assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), 'base\nAI\nfixed\n');

  // Two failures: the task stops for the person, who may still merge.
  task.verification = { state: 'pending', commit: task.result.commit, round: 3, failures: 1 };
  task.state = 'needs_review'; task.detail = 'verify_pending';
  report(2);
  await scheduler.collectVerifyReports();
  assert.equal(task.detail, 'verify_failed');
  assert.equal(task.verification.failures, 2);
  assert.equal((await scheduler.apply(task)).state, 'completed');
});

test('scheduler: verification follows the project setting and the lead', () => {
  const { Scheduler } = require('../orchestrator/scheduler');
  const s = Object.create(Scheduler.prototype);
  const base = { start: { commit: 'c' }, result: { commit: 'r' } };
  assert.equal(s.needsLocalVerify({ ...base, verify: { policy: 'none' }, acceptance: { localVerify: true } }), false);
  assert.equal(s.needsLocalVerify({ ...base, verify: { policy: 'never' }, acceptance: { localVerify: true } }), false);
  assert.equal(s.needsLocalVerify({ ...base, verify: { policy: 'always' } }), true);
  assert.equal(s.needsLocalVerify({ ...base, verify: { policy: 'auto' }, acceptance: { localVerify: false } }), false);
  assert.equal(s.needsLocalVerify({ ...base, verify: { policy: 'auto' }, acceptance: { localVerify: true } }), true);
  assert.equal(s.needsLocalVerify({ ...base }), false);   // an older app sent no setting
  assert.equal(s.asksLocalVerify({ ...base, verify: { policy: 'auto' } }), true);
  assert.equal(s.asksLocalVerify({ ...base, verify: { policy: 'always' } }), false);
});
