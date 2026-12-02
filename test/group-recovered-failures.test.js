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
