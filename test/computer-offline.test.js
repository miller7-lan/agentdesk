// 0.9.4: a group step whose local tool calls find the person's computer offline waits for the computer and
// continues in the same CLI session when it is back, instead of finishing on guesses or starting over.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Scheduler } = require('../orchestrator/scheduler');
const Store = require('../orchestrator/store');

const adapters = (...names) => Object.fromEntries(names.map((name) => [name, { bin: name, env: {} }]));

test('an offline local call turns the turn into computer_offline and the resumed turn reuses the session', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'offline-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new Store(':memory:');
  t.after(() => store.close());
  const calls = [];
  let scheduler;
  const adapter = async ({ name, prompt, session, onSession }) => {
    calls.push({ name, prompt, session });
    if (calls.length === 1) {
      onSession('sess-1');
      scheduler.recordOffline('task-1', 'accept', { operation: 'shell', command: 'npm test' });
      return { output: 'Could not run npm test; based on earlier records it passes.', usage: {} };
    }
    return { output: 'npm test: 7 passed', usage: {} };
  };
  const config = { workspaces: {}, adapters: adapters('codex', 'claude', 'antigravity'), stateDir: dir };
  scheduler = new Scheduler({ config, store, files: {}, adapter });
  const step = { id: 'accept', role: 'codex', capability: 'accept', write: false, dependsOn: [] };
  const task = { id: 'task-1', state: 'running', steps: [step] };
  scheduler.tasks.set(task.id, task);
  await assert.rejects(scheduler.execute(task, step, dir, new AbortController().signal, 'Accept'), /^Error: computer_offline:/);
  assert.equal(step.session, 'sess-1', 'session kept');
  assert.equal(step.offline, undefined);
  assert.deepEqual(step.offlineWait.calls.map((call) => call.command), ['npm test']);
  const note = Scheduler.offlineResumeNote(step.offlineWait);
  assert.match(note, /back online/);
  assert.match(note, /shell: npm test/);
  const { output } = await scheduler.execute(task, step, dir, new AbortController().signal, 'Accept' + note);
  assert.equal(output, 'npm test: 7 passed');
  assert.equal(calls[1].session, 'sess-1', 'the second turn continues the same session');
  assert.equal(calls[1].name, 'codex', 'not handed to another member');

  scheduler.waitForComputer(task);
  assert.equal(task.state, 'queued');
  assert.equal(task.waitingFor, 'computer');
  assert.equal(task.notBefore, undefined);
  assert.equal(scheduler.eventKind('waiting_computer'), 'waiting');
});
