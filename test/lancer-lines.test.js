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
  return window.AgentDeskLancer;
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

test('0.8.11: a running member’s work shows live, on its own line and on the lead’s', () => {
  const { toFixture } = load();
  const task = { id: 'eeeeeeee-5', prompt: '修一下测试', state: 'running', createdAt: '2026-12-02T03:00:00Z' };
  const groupModel = () => ({ nodes: [
    { role: 'claude', kind: 'plan', label: '规划', state: 'completed', at: '2026-12-02T03:00:01Z' },
    { role: 'codex', kind: 'step', label: '改代码', stepId: 'fix', state: 'running', at: '2026-12-02T03:00:05Z' },
  ] });
  const activities = { 'eeeeeeee-5:fix': { items: [
    { kind: 'command', command: 'npm test', status: 'completed', exitCode: 1 },
    { kind: 'edit', files: [{ path: '/Users/me/proj/src/a.js' }] },
    { kind: 'command', command: 'npm test -- a', status: 'running' },
    { kind: 'message', text: '再跑一次看看' },
  ] } };
  const fixture = toFixture({ projectName: 'p', tasks: [task], memberName: (id) => id, groupModel, activities });
  const own = fixture.messages['ai:codex'].find((row) => row.id === 'eeeeeeee-5:fix:live');
  assert.ok(own, 'live row on the member line');
  assert.equal(own.running, true);
  assert.equal(own.text, '▶ npm test（失败）\n✎ 修改 /Users/me/proj/src/a.js\n▶ npm test -- a（运行中）\n再跑一次看看');
  const lead = fixture.messages['ai:lead'].find((row) => row.id === 'eeeeeeee-5:fix:live');
  assert.ok(lead.text.startsWith('codex 正在做：\n'));
  // Finished: no live row.
  const done = toFixture({ projectName: 'p', tasks: [{ ...task, state: 'completed' }], memberName: (id) => id,
    groupModel: () => ({ nodes: [{ role: 'codex', kind: 'step', label: '改代码', stepId: 'fix', state: 'completed' }] }), activities });
  assert.equal(Object.values(done.messages).flat().some((row) => String(row.id).endsWith(':live')), false);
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
  assert.ok(fixture.messages['ai:claude'].some((row) => row.text === 'member report'));
});
