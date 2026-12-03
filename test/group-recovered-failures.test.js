const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const path = require('path');

// The real 12-02 「整机全局扫描」 task (texts replaced): Grok stalled, its resume hit the session lock, the model
// switch finished the scan, Codex was out of quota, the lead asked for one rework, and the second acceptance passed.
const task = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/group-recovered-failures.json'), 'utf8'));

function load() {
  const window = {};
  const context = vm.createContext({ window, document: { documentElement: {}, getElementById: () => null }, MutationObserver: class { observe() {} },
    matchMedia: () => ({ matches: false }), setTimeout, clearTimeout, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/lancer-shell.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/lanes.js'), 'utf8'), context);
  return window;
}

test('0.8.18: a task the lead accepted shows 完成 on every lane, with the recovered failures as a note', () => {
  const { AgentDeskLanes } = load();
  const { lanes, nodes } = AgentDeskLanes.groupModel(task, { memberName: (id) => id });
  assert.ok(nodes.some((node) => node.fail), 'the failures stay on the graph as history');
  for (const lane of lanes) {
    assert.equal(lane.failed, false, lane.role);
    assert.doesNotMatch(lane.status, /失败/, lane.role);
  }
  const grok = lanes.find((lane) => lane.role === 'grok');
  assert.match(grok.status, /^完成 · .*重试 2 次/);
  const lead = lanes.find((lane) => lane.role === 'claude');
  assert.match(lead.status, /^完成/);
  // Codex only ran out of quota: that is a hand-over, not a failure of Codex.
  const codex = lanes.find((lane) => lane.role === 'codex');
  if (codex) assert.equal(codex.status, '完成');
});

test('0.8.18: a failure nothing made good still says 有失败', () => {
  const { AgentDeskLanes } = load();
  const broken = { ...task, state: 'failed', steps: task.steps.map((step) => step.id === 'accept-2' ? { ...step, state: 'failed', error: 'cli_exit_1' } : step),
    events: task.events.filter((event) => !/accept-2:completed|acceptance_verdict:accept|^completed$/.test(event.detail)) };
  const { lanes } = AgentDeskLanes.groupModel(broken, { memberName: (id) => id });
  assert.equal(lanes.find((lane) => lane.role === 'claude').status, '有失败');
});

test('0.8.18: GitTree lane labels follow the same rule', () => {
  const window = load();
  const fixture = window.AgentDeskLancer.toFixture({ projectName: '测试', tasks: [task], memberName: (id) => id,
    groupModel: (item) => window.AgentDeskLanes.groupModel(item, { memberName: (id) => id }), selected: task.id });
  const labels = (fixture.lanes || Object.values(fixture).find((value) => Array.isArray(value) && value[0]?.statusLabel !== undefined) || [])
    .map((lane) => lane.statusLabel).filter(Boolean);
  assert.ok(labels.length >= 2, JSON.stringify(labels));
  assert.ok(labels.every((label) => !label.includes('失败')), JSON.stringify(labels));
});

function fixture() {
  const window = load();
  const f = window.AgentDeskLancer.toFixture({ projectName: '测试', tasks: [task], memberName: (id) => id,
    groupModel: (item) => window.AgentDeskLanes.groupModel(item, { memberName: (id) => id }), selected: task.id });
  const label = new Map(f.events.map((event) => [event.id, event.label]));
  return { f, label, window };
}

test('0.8.19: GitTree nodes — hand-overs come from the latest step, reassignment and rework are drawn', () => {
  const { f, label } = fixture();
  const hands = f.events.filter((event) => event.kind === 'handoff').map((event) => [label.get(event.reference), event.targetActor]);
  // Codex ran out of quota: the line goes from its reassignment to Grok, which starts on its own lane.
  assert.ok(hands.some(([from, to]) => /^codex 额度用尽 · 改派 → grok/.test(from) && to === 'grok'), JSON.stringify(hands));
  assert.ok(f.events.some((event) => event.lane === 'ai:grok' && event.kind === 'start' && /接手执行 · 改代码 · 清理/.test(event.label)));
  // Before each acceptance the line comes from the step just before (复核, then 返工), not from 扫描 at the top.
  const toLead = hands.filter(([, to]) => to === 'lead').map(([from]) => from);
  assert.deepEqual([...toLead], ['审查 · 复核', '返工 · 第 1 轮']);
  // The rework builds on the acceptance that asked for it, not on the start of the task.
  assert.ok(hands.some(([from, to]) => from === '验收 · 第 1 轮' && to === 'grok'), JSON.stringify(hands));
});

test('0.8.19: node labels hold no internal ids and 「要求返工」 is not an error', () => {
  const { f } = fixture();
  for (const event of f.events) assert.doesNotMatch(event.label, /accept-\d|rework-\d|group_shell/, event.label);
  const sentBack = f.events.filter((event) => event.kind === 'rework');
  assert.deepEqual([...sentBack.map((event) => event.label)], ['审查 · 复核', '验收 · 第 1 轮']);
  assert.ok(sentBack.every((event) => !event.fail));
});

test('0.8.19: commands show what ran; old group_shell records read as words and merge', () => {
  const { window } = fixture();
  const L = window.AgentDeskLanes;
  assert.equal(L.workLine({ kind: 'command', command: 'du -sh ~/Library/Caches/*', output: '1G' }).label, 'du -sh ~/Library/Caches/*');
  assert.equal(L.workLine({ kind: 'command', command: 'echo a', script: 'cd /Users/someone/x\necho a' }).label, 'cd ~/x');
  assert.equal(L.workLine({ kind: 'tool', name: 'mcp__agentdesk__group_shell', input: '{"script":"ls /Users/someone/Desktop"}' }).label, '在你电脑上运行命令 · ls ~/Desktop');
  const old = Array.from({ length: 7 }, () => ({ kind: 'run', ...L.workLine({ kind: 'command', command: 'group_shell', output: 'x' }), duration: '' }));
  const merged = L.mergeRuns(old);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].label, '在你电脑上运行命令 ×7');
});

test('0.8.19: the old English rework order reads as a Chinese list', () => {
  const { window } = fixture();
  const text = window.AgentDeskLanes.reworkBrief('Address the acceptance findings and finish the task.\nAcceptance summary: 只释放约 41 MiB。\n' +
    'Findings:\nmajor: /Users/someone/Library/Caches/x/update.zip: 1: 释放总量不够。: 重新扫描：先清不在运行的应用缓存。\nminor: /Users/someone/.npm/_cacache: 1: npm 缓存没清。: 执行 npm cache clean --force');
  assert.match(text, /^验收没通过，组长要求返工。/);
  assert.match(text, /\*\*验收结论\*\*　只释放约 41 MiB。/);
  assert.match(text, /- 【重要】 `~\/Library\/Caches\/x\/update.zip`\n  问题：释放总量不够。\n  建议：重新扫描：先清不在运行的应用缓存。/);
  assert.match(text, /- 【次要】 `~\/.npm\/_cacache`/);
  assert.doesNotMatch(text, /Address|Findings|someone/);
});

test('0.8.19: a member step card from the report', () => {
  const { window } = fixture();
  const card = window.AgentDeskLanes.stepCard({ state: 'completed', report: { goal: '清理缓存', result: 'done', summary: '释放 1.1 GB',
    changes: ['~/Library/Caches/a · 删除', '/Users/someone/.npm/_cacache · 清空'], needsYou: '重启 Antigravity' } });
  assert.match(card, /\*\*目标\*\*　清理缓存/);
  assert.match(card, /\*\*结果\*\*　完成 · 释放 1.1 GB/);
  assert.match(card, /- ~\/.npm\/_cacache · 清空/);
  assert.match(card, /> \*\*要你做\*\*　重启 Antigravity/);
  // No report (older tasks): the lead's order and the first lines of the output.
  const fallback = window.AgentDeskLanes.stepCard({ state: 'completed', brief: '扫描缓存目录，列出最大的', output: '共 3 个目录\n合计 1.2 GB\n细节…' });
  assert.match(fallback, /\*\*目标\*\*　扫描缓存目录，列出最大的\n\*\*结果\*\*　完成 · 共 3 个目录 合计 1.2 GB/);
});
