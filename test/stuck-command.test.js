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

function setup(t, busy, line = LINE) {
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
  fs.writeFileSync(log, line);
  const old = (Date.now() - 10 * 60_000) / 1000;
  fs.utimesSync(log, old, old);
  (scheduler.stepPids = new Map()).set('task-1:impl', child.pid);
  const controller = new AbortController();
  return { scheduler, task, step, controller };
}

// The CPU check reads /proc, and the orchestrator only runs on Linux (VPS2).
const linuxOnly = { skip: process.platform !== 'linux' && 'reads /proc; the orchestrator runs on Linux' };
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('an idle command with no result is ended by the lead and the member is woken with a note', linuxOnly, async (t) => {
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

test('a busy command is left alone, and a step is woken at most three times', linuxOnly, async (t) => {
  const { scheduler, task, step, controller } = setup(t, true);
  const now = Date.now();
  scheduler.wakeStuckCommand(task, step, controller, now);
  await settle(1500);
  assert.equal(scheduler.wakeStuckCommand(task, step, controller, now + 60_000), false);
  assert.equal(controller.signal.aborted, false);
  step.autoWakes = 3;
  assert.equal(scheduler.wakeStuckCommand(task, step, controller, now + 120_000), false);
});

// A command on the person's Mac runs there (a dmg build for minutes): the CLI here is idle and its log quiet meanwhile.
const REMOTE = 'stdout ' + JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c', step_index: 9, state: 'ACTIVE',
  step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'agentdesk_windows',
    ToolName: 'local_shell_run', Arguments: JSON.stringify({ script: 'npm run dist:mac', timeout_ms: 900000 }) } } } }) + '\n';

test('a command running on the person\'s computer is not woken for idle CPU here, and not stalled before the Bridge\'s limit', linuxOnly, async (t) => {
  const { scheduler, task, step, controller } = setup(t, false, REMOTE);
  const now = Date.now();
  scheduler.wakeStuckCommand(task, step, controller, now);
  await settle(300);
  assert.equal(scheduler.wakeStuckCommand(task, step, controller, now + 60_000), false);
  assert.equal(controller.signal.aborted, false);

  // The log was last written 10 minutes ago: past the 10-minute stall time, inside the 17 minutes a Mac command may take.
  scheduler.stepControllers = new Map([['task-1:impl', controller]]);
  scheduler.config.stuckCommandMs = 0;
  scheduler.watchStalls();
  assert.equal(controller.signal.aborted, false);
  const log = path.join(scheduler.config.stateDir, 'logs', 'task-1', 'impl.log');
  const older = (Date.now() - 18 * 60_000) / 1000;
  fs.utimesSync(log, older, older);
  step.startedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  scheduler.watchStalls();
  assert.match(String(controller.signal.reason?.message), /^cli_stalled/);
});

test('a command running here with no result is still stalled at the member\'s stall time', (t) => {
  const { scheduler, task, step, controller } = setup(t, false);
  scheduler.stepControllers = new Map([['task-1:impl', controller]]);
  scheduler.config.stuckCommandMs = 0;
  step.startedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  scheduler.watchStalls();
  assert.match(String(controller.signal.reason?.message), /^cli_stalled/);
});
