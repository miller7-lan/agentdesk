// 2026-12-03 00:51: Antigravity's `node -e` check waited 12 minutes on a socket that never connected; only the
// 45-minute step limit would have ended it. A command with no result for 3 minutes whose processes sit idle is
// ended by the lead and the member is woken in the same session; a busy command is left alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Store = require('../orchestrator/store');
const { Scheduler } = require('../orchestrator/scheduler');

const LINE = 'stdout ' + JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c', step_index: 34, state: 'ACTIVE',
  step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'node -e "hang()"' } } } }) + '\n';

function setup(t, busy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-'));
  const store = new Store(':memory:');
  const scheduler = new Scheduler({ config: { stateDir: dir, workspaces: {}, adapters: { antigravity: { bin: 'agy', env: {} } } },
    store, files: {}, adapter: async () => ({ output: '' }) });
  const child = spawn(process.execPath, ['-e', busy ? 'for(;;){}' : 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const task = { id: 'task-1', state: 'running', steps: [] };
  const step = { id: 'impl', role: 'antigravity', state: 'running', capability: 'implement' };
  task.steps.push(step);
  scheduler.tasks.set(task.id, task);
  fs.mkdirSync(path.join(dir, 'logs', task.id), { recursive: true });
  const log = path.join(dir, 'logs', task.id, step.id + '.log');
  fs.writeFileSync(log, LINE);
  const old = (Date.now() - 10 * 60_000) / 1000;
  fs.utimesSync(log, old, old);
  (scheduler.stepPids = new Map()).set('task-1:impl', child.pid);
  const controller = new AbortController();
  return { scheduler, task, step, controller };
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('an idle command with no result is ended by the lead and the member is woken with a note', async (t) => {
  const { scheduler, task, step, controller } = setup(t, false);
  const now = Date.now();
  assert.equal(scheduler.wakeStuckCommand(task, step, controller, now), false);          // first CPU sample
  await settle(300);
  assert.equal(scheduler.wakeStuckCommand(task, step, controller, now + 60_000), true);
  assert.equal(controller.signal.reason.message, 'steered');
  assert.equal(step.autoWakes, 1);
  assert.equal(step.guidance.at(-1).from, 'auto');
  assert.match(step.guidance.at(-1).text, /（主控）上一条命令 `node -e "hang\(\)"`/);
  assert.match(step.guidance.at(-1).text, /timeout 120/);
});

test('a busy command is left alone, and a step is woken at most three times', async (t) => {
  const { scheduler, task, step, controller } = setup(t, true);
  const now = Date.now();
  scheduler.wakeStuckCommand(task, step, controller, now);
  await settle(1500);
  assert.equal(scheduler.wakeStuckCommand(task, step, controller, now + 60_000), false);
  assert.equal(controller.signal.aborted, false);
  step.autoWakes = 3;
  assert.equal(scheduler.wakeStuckCommand(task, step, controller, now + 120_000), false);
});
