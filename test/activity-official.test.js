// The dispatch conversation shows what each CLI's own interface shows (2026-12-03 09.17: 「以官方为准」).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseActivity, grokUpdates, stepActivity } = require('../orchestrator/activity');

const line = (update, ms) => JSON.stringify({ timestamp_us: ms * 1000, method: 'session/update', params: { sessionId: 's1', update } });

test('a Grok session file gives thinking, tools with labels and output, searches with query, retries and the turn', () => {
  const text = [
    line({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'the brief' } }, 1000),
    line({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me ' } }, 1100),
    line({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'look.' } }, 1200),
    line({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'run_terminal_command', rawInput: { command: 'git status' },
      _meta: { 'x.ai/tool': { name: 'run_terminal_command', label: 'Run Command' } } }, 1300),
    line({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: { type: 'Bash', output: [...Buffer.from('clean\n')], exit_code: 0 } }, 2300),
    line({ sessionUpdate: 'tool_call', toolCallId: 'w1', title: 'Web search:', kind: 'search', rawInput: { variant: 'WebSearch', backend: true } }, 2400),
    line({ sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'completed', rawOutput: { action: { query: 'scstream latency', sources: [{ url: 'https://a' }, { url: 'https://b' }] } } }, 2600),
    line({ sessionUpdate: 'retry_state', type: 'retrying', attempt: 1, max_retries: 15, reason: 'Transport error' }, 2700),
    line({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } }, 2800),
    line({ sessionUpdate: 'turn_completed', stop_reason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, reasoningTokens: 5, apiDurationMs: 1800, costUsdTicks: 2e9 } }, 2900),
    line({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '（主控）换个办法' } }, 3000),
  ].join('\n');
  const items = grokUpdates(text).items;
  // a resumed turn's prompt repeats the brief with the guidance; the guidance is shown from the step itself
  assert.deepEqual(items.map((item) => item.kind), ['thinking', 'command', 'search', 'retry', 'message', 'turn']);
  assert.equal(items[0].text, 'Let me look.');
  assert.equal(items[1].command, 'git status');
  assert.equal(items[1].label, 'Run Command');
  assert.equal(items[1].output, 'clean\n');
  assert.equal(items[1].exitCode, 0);
  assert.equal(items[1].durationMs, 1000);
  assert.equal(items[2].text, 'scstream latency');
  assert.equal(items[2].found, 2);
  assert.deepEqual([items[3].attempt, items[3].max], [1, 15]);
  assert.deepEqual(items[5].usage, { input: 100, output: 20, cached: 50, reasoning: 5 });
  assert.equal(items[5].costUsd, 0.2);
});

test('a Grok step reads its session file instead of the plain log', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-act-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'cli-history', 'adapter-group-mac', 'grok', '.grok', 'sessions', '%2Fwork', 'sess-1234');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'updates.jsonl'), line({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from the session' } }, 1) + '\n');
  fs.mkdirSync(path.join(dir, 'logs', 'task-1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'logs', 'task-1', 'look.log'), 'stdout plain final text\n');
  const task = { id: 'task-1', owner: 'mac', steps: [{ id: 'look', role: 'grok', state: 'running', session: 'sess-1234' }] };
  const activity = await stepActivity(dir, task, 'look');
  assert.equal(activity.source, 'grok-session');
  assert.deepEqual(activity.items.map((item) => item.text), ['from the session']);
});

test('Claude retries, background tasks, todo lists, edit diffs and the turn summary are kept', () => {
  const out = (event) => 'stdout ' + JSON.stringify(event);
  const log = [
    out({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', session_id: 'c1' }),
    out({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: 'overloaded' }),
    out({ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'a.js', old_string: 'x', new_string: 'y\nz' } },
      { type: 'tool_use', id: 'd1', name: 'TodoWrite', input: { todos: [{ content: 'one', status: 'completed' }, { content: 'two', status: 'in_progress' }] } },
      { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } },
    ] } }),
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }, { type: 'tool_result', tool_use_id: 'b1', content: 'pass' }] } }),
    out({ type: 'system', subtype: 'task_started', task_id: 'k1', description: 'Build', task_type: 'local_bash' }),
    out({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', duration_ms: 1200 }),
    out({ type: 'result', duration_ms: 157000, duration_api_ms: 90000, num_turns: 4, total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 300, cache_read_input_tokens: 900 } }),
  ].join('\n');
  const items = parseActivity('claude', log).items;
  assert.deepEqual(items.map((item) => item.kind), ['session', 'retry', 'edit', 'plan', 'command', 'background', 'turn']);
  assert.equal(items[0].model, 'claude-opus-5-5');
  assert.deepEqual([items[1].attempt, items[1].max, items[1].reason], [2, 10, '529 overloaded']);
  assert.deepEqual([items[2].files[0].added, items[2].files[0].removed, items[2].status], [2, 1, 'completed']);
  assert.match(items[2].files[0].diff, /^-x\n\+y\n\+z$/);
  assert.deepEqual(items[3].steps.map((step) => [step.text, step.done, step.active]), [['one', true, false], ['two', false, true]]);
  assert.deepEqual([items[4].tool, items[4].description, items[4].output], ['Bash', 'Run tests', 'pass']);
  assert.deepEqual([items[5].text, items[5].status, items[5].durationMs], ['Build', 'completed', 1200]);
  assert.deepEqual([items[6].durationMs, items[6].turns, items[6].usage.output], [157000, 4, 300]);
});

test('Antigravity keeps its task list, tool durations and the turn; Codex its turn usage', () => {
  const out = (event) => 'stdout ' + JSON.stringify(event);
  const agy = parseActivity('antigravity', [
    out({ event: 'init', conversation_id: 'conv-1' }),
    out({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_steps',
      tool_info: { parameters: { steps: [{ status: 'in_progress', title: 'Audit' }, { status: 'pending', title: 'Test' }] } } } }),
    out({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 1.5,
      tool_info: { parameters: { CommandLine: 'ls' }, output: 'Command exited with code 0.' } } }),
    out({ event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'update_steps',
      tool_info: { parameters: { steps: [{ status: 'completed', title: 'Audit' }, { status: 'in_progress', title: 'Test' }] } } } }),
    out({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', duration_seconds: 9.5, usage: { input_tokens: 5, output_tokens: 7 } } }),
  ].join('\n')).items;
  assert.deepEqual(agy.map((item) => item.kind), ['session', 'plan', 'command', 'turn', 'message']);
  assert.deepEqual(agy[1].steps.map((step) => step.done), [true, false]);   // one list, updated in place
  assert.equal(agy[2].durationMs, 1500);
  assert.equal(agy[3].durationMs, 9500);
  const codex = parseActivity('codex', [
    out({ type: 'thread.started', thread_id: 'th-1' }),
    out({ type: 'item.started', item: { id: '1', type: 'command_execution', command: 'npm test', status: 'in_progress' } }),
    out({ type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 20, output_tokens: 9, reasoning_output_tokens: 3 } }),
  ].join('\n')).items;
  assert.deepEqual(codex.map((item) => item.kind), ['session', 'command', 'turn']);
  assert.equal(codex[1].status, 'running');
  assert.deepEqual(codex[2].usage, { input: 50, output: 9, cached: 20, reasoning: 3 });
});
