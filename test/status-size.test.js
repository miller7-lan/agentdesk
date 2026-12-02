// 0.10.0: a long group task (many rework rounds) must still fit one frame, or the app cannot load its status.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler } = require('../orchestrator/scheduler');
const Store = require('../orchestrator/store');
const { encode, MAX_FRAME } = require('../orchestrator/transport');

test('status of a long task is shortened to fit one frame, newest steps whole', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const scheduler = new Scheduler({ config: { workspaces: { w: { repository: '/tmp' } }, adapters: {}, stateDir: '/tmp' }, store, files: {} });
  const long = '中文说明'.repeat(1500);
  const steps = Array.from({ length: 24 }, (_, i) => ({ id: 'rework-' + i, role: 'codex', capability: 'implement', state: 'completed',
    brief: long, output: long, paths: ['src/a.js'], verdict: { verdict: 'rework', summary: long } }));
  const task = { id: '11111111-2222-7333-8444-555555555555', workspace: 'w', state: 'needs_review', steps, reviews: {} };
  scheduler.tasks.set(task.id, task);
  assert.ok(encode(scheduler.fullStatus(task.id)).length > MAX_FRAME, 'the fixture is too big without the guard');
  const status = scheduler.status(task.id);
  assert.ok(encode(status).length < MAX_FRAME - 30 * 1024, 'fits with room for the frame envelope');
  assert.equal(status.compacted, true);
  assert.ok(status.steps.at(-1).output.length > status.steps[0].output.length, 'newest step keeps more than older ones');
  assert.ok(status.steps[0].output.length <= 301, 'older steps shortened');
  assert.deepEqual(status.steps[0].paths, ['src/a.js'], 'changed files stay');
});
