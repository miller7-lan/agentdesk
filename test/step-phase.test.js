// The person can tell what a running step waits on (2026-12-03: 「看不出是指令延迟还是 AI 启动」).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Store = require('../orchestrator/store');
const { Scheduler } = require('../orchestrator/scheduler');

const out = (event) => 'stdout ' + JSON.stringify(event);

test('a running step says whether it starts, thinks, waits for the model, runs a command, waits for a background one or retries', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-'));
  const store = new Store(':memory:');
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const scheduler = new Scheduler({ config: { stateDir: dir, workspaces: {}, adapters: { claude: { bin: 'c', env: {} }, antigravity: { bin: 'a', env: {} } } },
    store, files: {}, adapter: async () => ({ output: '' }) });
  let now = Date.parse('2026-12-03T02:00:00Z');
  scheduler.now = () => now;
  fs.mkdirSync(path.join(dir, 'logs', 't1'), { recursive: true });
  const log = path.join(dir, 'logs', 't1', 's.log');
  const task = { id: 't1', steps: [] };
  const step = { id: 's', role: 'claude', state: 'running', startedAt: '2026-12-03T01:59:00Z' };
  const phase = () => scheduler.stepPhase(task, step).live;
  assert.equal(phase().phase, 'starting');
  fs.writeFileSync(log, out({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }] } }) + '\n');
  assert.equal(phase().phase, 'thinking');
  fs.appendFileSync(log, out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'npm test' } }] } }) + '\n');
  now += 5000;
  const running = phase();
  assert.equal(running.phase, 'command');
  assert.equal(running.current.text, 'npm test');
  assert.equal(running.phaseSince, new Date(now).toISOString());
  now += 30000;
  assert.equal(phase().phaseSince, new Date(now - 30000).toISOString());   // same command: same since
  fs.appendFileSync(log, out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'ok' }] } }) + '\n');
  assert.equal(phase().phase, 'waiting_model');
  fs.appendFileSync(log, out({ type: 'system', subtype: 'api_retry', attempt: 3, max_retries: 10, error: 'overloaded' }) + '\n');
  assert.deepEqual([phase().phase, phase().current.attempt], ['retrying', 3]);
  step.role = 'antigravity';
  fs.writeFileSync(log, out({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'done' } }) + '\n' +
    'stderr root agent idle; waiting up to 44m0s for 1 background task(s)\n');
  assert.equal(phase().phase, 'background');
  step.guidance = [{ from: 'auto', text: '（主控）…', at: new Date(Date.now() + 60000).toISOString() }];   // after the log's last write
  assert.equal(phase().phase, 'woken');
});

test('status leaves out the kept copy of steps so a long task still fits one frame', () => {
  const store = new Store(':memory:');
  try {
    const scheduler = new Scheduler({ config: { stateDir: os.tmpdir(), workspaces: {}, adapters: {} }, store, files: {}, adapter: async () => ({ output: '' }) });
    scheduler.tasks.set('k', { id: 'k', state: 'planning', steps: [], keptSteps: [{ id: 'a', output: 'x'.repeat(1000) }] });
    assert.equal(scheduler.status('k').keptSteps, undefined);
  } finally { store.close(); }
});

test('a Grok step writing only to its own session file is not stopped as stalled', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-'));
  const store = new Store(':memory:');
  try {
    const scheduler = new Scheduler({ config: { stateDir: dir, workspaces: {}, stallTimeoutMs: 600_000, stuckCommandMs: 0, adapters: { grok: { bin: 'g', env: {} } } },
      store, files: {}, adapter: async () => ({ output: '' }) });
    const session = 'a3154988-d1fd-443e-99a3-11203c90324a';
    const sessions = path.join(dir, 'cli-history', 'adapter-group-mac', 'grok', '.grok', 'sessions', 'cwd', session);
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, 'updates.jsonl'), '{}\n');           // written just now
    const step = { id: 'review', role: 'grok', state: 'running', session, startedAt: new Date(Date.now() - 11 * 60_000).toISOString() };
    const task = { id: 't', owner: 'mac', state: 'running', steps: [step] };
    scheduler.tasks.set('t', task);
    const controller = new AbortController();
    scheduler.stepControllers = new Map([['t:review', controller]]);
    scheduler.save = () => {};
    scheduler.watchStalls();
    assert.equal(controller.signal.aborted, false);
    fs.utimesSync(path.join(sessions, 'updates.jsonl'), new Date(Date.now() - 11 * 60_000), new Date(Date.now() - 11 * 60_000));
    scheduler.watchStalls();
    assert.match(String(controller.signal.reason?.message), /^cli_stalled/);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
