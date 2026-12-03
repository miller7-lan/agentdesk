const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const path = require('path');

function load() {
  const window = {};
  const context = vm.createContext({ window, document: { documentElement: {}, getElementById: () => null }, MutationObserver: class { observe() {} },
    matchMedia: () => ({ matches: false }), setTimeout, clearTimeout, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/lancer-shell.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/lanes.js'), 'utf8'), context);
  return { ...window.AgentDeskLancer, groupModel: window.AgentDeskLanes.groupModel };
}

test('0.8.6: a follow-up (继续, 让组长重新来) joins the task line it answers instead of adding one more line', () => {
  const { toFixture } = load();
  const tasks = [
    { id: 'aaaaaaaa-1', prompt: '全面检查一下mac的所有文件', state: 'failed', createdAt: '2026-12-01T17:57:07Z' },
    { id: 'bbbbbbbb-2', prompt: '继续\n\n上次任务（失败）：全面检查一下mac的所有文件', state: 'cancelled', replyTo: 'aaaaaaaa-1', createdAt: '2026-12-01T18:24:56Z' },
    { id: 'cccccccc-3', prompt: '全面检查一下mac的所有文件\n\n（上一次没完成：已请求取消。）', state: 'planning', replyTo: 'bbbbbbbb-2', createdAt: '2026-12-01T18:25:16Z' },
    { id: 'dddddddd-4', prompt: '另一个问题', state: 'completed', createdAt: '2026-12-01T18:30:00Z' },
  ];
  const fixture = toFixture({ projectName: '种子', tasks, memberName: (id) => id, groupModel: () => null, selected: 'aaaaaaaa-1' });
  const lines = fixture.sidebar.find((item) => item.id === 'tasks').sessions;
  assert.equal(lines.length, 2);
  const chain = lines.find((line) => line.count === 3);
  assert.equal(chain.id, 'cccccccc-3');                  // clicking it opens the newest attempt
  assert.equal(chain.title, '全面检查一下mac的所有文件');
  assert.equal(chain.status, 'run');
  assert.equal(chain.selected, true);
  const asks = Object.values(fixture.messages).flat().filter((row) => row.kind === 'user').map((row) => row.text);
  assert.ok(asks.includes('继续'));                       // what the person typed, without the context for the lead
  assert.ok(!asks.some((text) => text.includes('上次任务（') || text.includes('上一次没完成')));
});

test('2026-12-03: the group chat shows steps only; a member\'s work log stays in its dispatch conversation', () => {
  const { toFixture } = load();
  const task = { id: 'eeeeeeee-5', prompt: '修一下测试', state: 'running', createdAt: '2026-12-02T03:00:00Z' };
  const groupModel = () => ({ nodes: [
    { role: 'claude', kind: 'plan', label: '规划', state: 'completed', at: '2026-12-02T03:00:01Z' },
    { role: 'codex', kind: 'step', label: '改代码', stepId: 'fix', state: 'running', at: '2026-12-02T03:00:05Z', model: 'gpt-x' },
  ] });
  const activities = { 'eeeeeeee-5:fix': { items: [
    { kind: 'command', command: 'npm test', status: 'completed', exitCode: 1 },
    { kind: 'message', text: '再跑一次看看' },
  ] } };
  const group = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel, activities });
  const rows = Object.values(group.messages).flat();
  assert.ok(rows.some((row) => row.id === 'eeeeeeee-5:fix'), 'the step itself is listed');
  assert.equal(rows.some((row) => String(row.id).endsWith(':live')), false);
  assert.equal(rows.some((row) => (row.steps || []).some((step) => /npm test/.test(step.label))), false);
  const dispatch = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel, activities,
    dispatch: { provider: 'codex', model: 'gpt-x', items: [{ t: 'dispatch-step', taskId: 'eeeeeeee-5', stepId: 'fix', snap: { state: 'running', model: 'gpt-x' } }] } });
  assert.ok(Object.values(dispatch.messages).flat().some((row) => /npm test/.test(String(row.text || '') + JSON.stringify(row.steps || []))));
});

test('0.8.13: 让组长重新来 shows as a retry, and a failure is shown in words when known', () => {
  const { toFixture } = load();
  const tasks = [
    { id: 'ffffffff-1', prompt: '写一份报告放桌面', state: 'failed', createdAt: '2026-12-02T05:00:00Z', error: "ENOENT: no such file or directory, realpath '/Users/me/Desktop/p'" },
    { id: 'ffffffff-2', replyTo: 'ffffffff-1', prompt: '写一份报告放桌面\n\n（上一次没完成：找不到文件夹。请组长先查清原因，再换个办法重新安排。）', state: 'planning', createdAt: '2026-12-02T05:01:00Z' },
  ];
  const describe = (text) => /ENOENT/.test(text) ? '找不到文件夹「/Users/me/Desktop/p」' : text;
  const fixture = toFixture({ projectName: 'p', tasks, memberName: (id) => id, groupModel: () => null, describe });
  const rows = Object.values(fixture.messages).flat();
  assert.deepEqual(rows.filter((row) => row.kind === 'user').map((row) => row.text), ['写一份报告放桌面', '让组长重新来']);
  assert.ok(rows.some((row) => row.kind === 'assistant' && row.text === '找不到文件夹「/Users/me/Desktop/p」'));
});

test('a Claude member keeps its lane and a direct answer has exactly one tree event', () => {
  const { toFixture } = load();
  const task = { id: 'qa', state: 'completed', prompt: 'hello', answer: 'answer' };
  const fixture = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id,
    groupModel: () => ({ nodes: [
      { role: 'claude', label: '组长答复', kind: 'commit', summary: 'answer' },
      { role: 'claude', label: '实现', memberStep: true, stepId: 'write', state: 'completed', summary: 'member report' },
    ] }) });
  assert.equal(fixture.events.filter((e) => e.label === '组长答复').length, 1);
  // 0.8.19: a member's finished step reads as a card; its report is in the 结果 line.
  assert.ok(fixture.messages['ai:claude'].some((row) => String(row.text || '').includes('**结果**') && String(row.text).includes('member report')));
});

test('GitTree keeps a timed-out attempt, its CLI error, retry, and failed verdict after recovery', () => {
  const { toFixture, groupModel } = load();
  const task = {
    id: 'qa', prompt: '扫描并清理', state: 'running', createdAt: 1000,
    plan: { approved: 1, rounds: [{ steps: [{ id: 'scan' }, { id: 'clean' }, { id: 'verify' }] }] },
    steps: [
      { id: 'scan', role: 'grok', model: 'fast', capability: 'scout', state: 'completed', startedAt: 6000, finishedAt: 7000,
        history: [{ role: 'grok', model: 'slow', error: 'cli_exit_1: Session ID is already in use.' }] },
      { id: 'clean', role: 'grok', capability: 'implement', state: 'completed', dependsOn: ['scan'], startedAt: 8100, finishedAt: 8200 },
      { id: 'verify', role: 'claude', capability: 'review', state: 'completed', dependsOn: ['scan', 'clean'], startedAt: 9000, finishedAt: 10000,
        verdict: { verdict: 'rework', summary: '只释放 41 MiB，目标未达到' } },
    ],
    events: [
      { detail: 'plan_ready', time: 1300 }, { detail: 'plan_auto_approved', time: 1400 },
      { detail: 'scan:started', role: 'grok', time: 2000 },
      { detail: 'scan:stalled:grok:10', time: 3000 },
      { detail: 'scan:resuming_session', role: 'grok', time: 3100 },
      { detail: 'scan:failed', role: 'grok', time: 4200 },
      { detail: 'scan:handover:grok/slow->grok/fast', time: 5000 },
      { detail: 'clean:reassigned:codex->grok:quota', role: 'codex', time: 8000 },
    ],
  };
  const f = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel });
  const stalled = f.events.find((e) => e.label.includes('无输出'));
  const failed = f.events.find((e) => e.summary.includes('Session ID'));
  assert.equal(stalled?.kind, 'error');
  assert.equal(failed?.lane, 'ai:grok');
  assert.ok(f.events.some((e) => e.kind === 'retry' && e.retryTarget === stalled.id));
  assert.ok(f.events.some((e) => e.lane === 'ai:codex' && e.summary.includes('额度')));
  // 0.8.19: a review that sent the work back is 「要求返工」 (its own node), not an error.
  assert.equal(f.events.find((e) => e.id === 'qa:verify')?.kind, 'rework');
  assert.equal(f.events.find((e) => e.id === 'qa:verify')?.fail, false);
  assert.ok(f.events.find((e) => e.id === 'qa:verify')?.summary.includes('只释放 41 MiB'));
  assert.equal(f.events.find((e) => e.id === 'qa:scan')?.fail, false);
});

test('opening a particular dispatch preserves the group tree and filters the conversation by its step records', () => {
  const { toFixture, groupModel } = load();
  const task = { id: 'qa', prompt: '两项独立任务', steps: [
    { id: 'a', role: 'grok', capability: 'scout', state: 'completed', output: 'dispatch A' },
    { id: 'b', role: 'grok', capability: 'research', state: 'completed', output: 'dispatch B' },
  ] };
  const f = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel,
    dispatch: { provider: 'grok', items: [{ t: 'dispatch-step', taskId: 'qa', stepId: 'b', snap: {} }] } });
  assert.ok(f.events.some((e) => e.id === 'qa:a'), 'A is still in the group tree');
  assert.ok(f.messages['ai:grok'].some((row) => String(row.text || '').includes('dispatch B')));
  assert.ok(!f.messages['ai:grok'].some((row) => String(row.text || '').includes('dispatch A')));
});

test('a dispatch keeps its live log when the group list refresh brings steps without models (2026-12-03 08.23.11)', () => {
  const { toFixture, groupModel } = load();
  // The list refresh's task summary: steps carry no model.
  const task = { id: 'qb', prompt: '调研', state: 'running', steps: [
    { id: 'research', role: 'grok', capability: 'research', state: 'running' },
  ] };
  const activity = { items: [{ kind: 'message', text: '我先看项目里现有的远程桌面代码' }] };
  const dispatch = (model) => ({ provider: 'grok', model,
    items: [{ t: 'dispatch-step', taskId: 'qb', stepId: 'research', snap: { state: 'running', model: 'grok-4.7' } }] });
  const live = (f) => f.messages['ai:grok'].some((row) => String(row.text || '').includes('远程桌面代码'));
  const f = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel, activities: { 'qb:research': activity },
    dispatch: dispatch('grok-4.7') });
  assert.ok(live(f), 'the running step\'s log stays in its conversation');
  const other = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel, activities: { 'qb:research': activity },
    dispatch: dispatch('grok-4.5') });
  assert.ok(!live(other), 'a conversation of another model does not take it');
});

test('queued steps are marked pending and get no line on the tree (2026-12-03 08.37.08)', () => {
  const { toFixture, groupModel } = load();
  const task = { id: 'qc', prompt: '改造', state: 'running', steps: [
    { id: 'import', role: 'codex', capability: 'implement', state: 'completed' },
    { id: 'core', role: 'codex', capability: 'implement', state: 'queued', dependsOn: ['import'] },
  ] };
  const f = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel });
  const core = f.events.find((e) => e.id === 'qc:core');
  assert.equal(core.pending, true);
  assert.equal(core.reference, undefined);
  assert.ok(!f.events.find((e) => e.id === 'qc:import').pending);
});

test('0.9.3: a task line shows its newest real request; 继续 keeps the title; long tasks get room in the tree', () => {
  const { toFixture } = load();
  const tasks = [
    { id: 'aaaaaaaa-1', prompt: 'calc.py 里的 add 函数算错了，请修好它', state: 'needs_review', createdAt: '2026-12-02T10:00:00Z' },
    { id: 'bbbbbbbb-2', prompt: '新写一个命令行工具 src/cli.js', state: 'running', replyTo: 'aaaaaaaa-1', createdAt: '2026-12-02T12:39:00Z' },
    { id: 'cccccccc-3', prompt: '另一个问题', state: 'failed', createdAt: '2026-12-02T12:40:00Z' },
    { id: 'dddddddd-4', prompt: '继续\n\n上次任务（失败）：另一个问题', state: 'running', replyTo: 'cccccccc-3', createdAt: '2026-12-02T12:41:00Z' },
  ];
  const fixture = toFixture({ projectName: '测试', tasks, memberName: (id) => id, groupModel: () => null, selected: 'bbbbbbbb-2' });
  const lines = fixture.sidebar.find((item) => item.id === 'tasks').sessions;
  assert.equal(lines.find((line) => line.id === 'bbbbbbbb-2').title, '新写一个命令行工具 src/cli.js');
  assert.equal(lines.find((line) => line.id === 'dddddddd-4').title, '另一个问题');
  assert.ok(fixture.minimumGraphHeight >= fixture.events.length * 36);
});

test('0.9.6: member lanes carry their AI company logo; the person and 本机 have none', () => {
  const { toFixture } = load();
  const task = { id: 'gggggggg-6', prompt: '修一下测试', state: 'completed', createdAt: '2026-12-02T03:00:00Z' };
  const groupModel = () => ({ nodes: [
    { role: 'claude', kind: 'plan', label: '规划', state: 'completed', at: '2026-12-02T03:00:01Z' },
    { role: 'codex', kind: 'step', label: '改代码', stepId: 'fix', state: 'completed', at: '2026-12-02T03:00:05Z' },
    { role: 'antigravity', kind: 'step', label: '审查', stepId: 'rev', state: 'completed', at: '2026-12-02T03:00:09Z' },
  ] });
  const fixture = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel });
  const logo = Object.fromEntries(fixture.lanes.map((lane) => [lane.id, lane.logo]));
  assert.equal(logo['ai:lead'], './avatar-assets/claude.svg');
  assert.match(logo['ai:codex'], /^\.\/avatar-assets\/codex-(dark|light)\.svg$/);
  assert.equal(logo['ai:antigravity'], './avatar-assets/antigravity.svg');
  for (const lane of fixture.lanes.filter((item) => ['you', 'local'].includes(item.relay?.[0]))) assert.equal(lane.logo, undefined);
  const { PATCHES } = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/vendor/lancer-process/process.js'), 'utf8')
    .includes('className:"lt-wrap"') ? { PATCHES: true } : { PATCHES: false };
  assert.ok(PATCHES, 'bundle shows the logo in front of the member tag');
});

test('0.9.9: messages sent to a task later show on the lead line at their time', () => {
  const { toFixture } = load();
  const task = { id: 'hhhhhhhh-7', prompt: '修一下测试', state: 'needs_review', createdAt: '2026-12-02T03:00:00Z',
    userLog: [{ text: '再验收一次', at: '2026-12-02T03:00:07Z' }] };
  const groupModel = () => ({ nodes: [
    { role: 'claude', kind: 'plan', label: '规划', state: 'completed', at: '2026-12-02T03:00:01Z' },
    { role: 'codex', kind: 'step', label: '改代码', stepId: 'fix', state: 'completed', at: '2026-12-02T03:00:05Z' },
    { role: 'claude', kind: 'review', label: '验收', stepId: 'accept-2', state: 'completed', at: '2026-12-02T03:00:09Z' },
  ] });
  const fixture = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel });
  const lead = fixture.messages['ai:lead'];
  const said = lead.find((row) => row.id === 'hhhhhhhh-7:said:0');
  assert.ok(said, 'follow-up row on the lead line');
  assert.equal(said.kind, 'user');
  assert.equal(said.text, '再验收一次');
  const events = fixture.events;
  const before = events.filter((event) => event.time < said.time).length;
  assert.ok(before > 0 && before < events.length, 'placed between the events around its time');
});
