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
