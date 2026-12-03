// Turns a step's CLI log into the member's working record: what it thought, which commands it ran and what
// they printed, which files it changed, which tools and searches it used, and what it said.
// The log holds one line per CLI output line, prefixed "stdout " or "stderr "; secrets are already redacted.
// Every CLI reports this differently, so each has a small reader; unknown JSON falls back to any text it carries.
const { constants, readFileSync, writeFileSync, renameSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { open } = require('node:fs/promises');
const path = require('node:path');

const MAX_READ = 1536 * 1024;
const MAX_ITEMS = 300;
const MAX_TEXT = 4000;
const MAX_OUTPUT = 3000;

const clip = (value, limit = MAX_TEXT) => {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value);
  return text.length > limit ? text.slice(0, limit) + '…' : text;
};
const tailClip = (value, limit = MAX_OUTPUT) => {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value);
  return text.length > limit ? '…' + text.slice(-limit) : text;
};
const brief = (input) => {
  if (!input || typeof input !== 'object') return clip(input, 300);
  const pick = input.command ?? input.cmd ?? input.CommandLine ?? input.commandLine ?? input.file_path ?? input.path ??
    input.absolute_path ?? input.target_file ?? input.target_directory ?? input.Path ?? input.AbsolutePath ?? input.SearchPath ?? input.Url ?? input.Query ?? input.Pattern ?? input.TargetFile ?? input.targetFile ?? input.DirectoryPath ?? input.directoryPath ??
    input.pattern ?? input.query ?? input.url;
  return clip(typeof pick === 'string' ? pick : JSON.stringify(input), 300);
};
const textOf = (content) => Array.isArray(content)
  ? content.map((part) => typeof part === 'string' ? part : part?.text ?? '').join('')
  : typeof content === 'string' ? content : content === undefined ? '' : JSON.stringify(content);
// Antigravity reaches the person's computer through one MCP gateway. Show the real tool it called and its
// arguments rather than the gateway's name.
const unwrapTool = (name, input) => {
  if (name !== 'call_mcp_tool' || !input || typeof input !== 'object') return { name, input };
  let args = input.Arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { /* keep the text */ }
  }
  return { name: input.ToolName || name, input: args ?? input };
};

// Lines added and removed by an edit, when the tool input carries the text (Claude Edit/Write/MultiEdit), with a short
// diff the way Claude Code shows it under ⎿.
function editLines(input) {
  if (!input || typeof input !== 'object') return {};
  const pairs = Array.isArray(input.edits) ? input.edits.map((edit) => [edit.old_string, edit.new_string])
    : typeof input.old_string === 'string' || typeof input.new_string === 'string' ? [[input.old_string, input.new_string]]
      : typeof input.content === 'string' ? [['', input.content]] : [];
  if (!pairs.length) return {};
  const lines = (text) => (typeof text === 'string' && text ? text.split('\n') : []);
  let added = 0; let removed = 0; const diff = [];
  for (const [before, after] of pairs) {
    const old = lines(before); const next = lines(after);
    removed += old.length; added += next.length;
    for (const line of old) if (diff.length < 24) diff.push('-' + line.slice(0, 200));
    for (const line of next) if (diff.length < 24) diff.push('+' + line.slice(0, 200));
  }
  return { added, removed, diff: diff.join('\n') };
}

// Token use in one shape: input, output, cached input, reasoning.
function turnUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const pick = (...names) => names.map((name) => raw[name]).find((value) => Number.isFinite(value));
  const usage = { input: pick('input_tokens', 'inputTokens', 'prompt_tokens'),
    output: pick('output_tokens', 'outputTokens', 'completion_tokens'),
    cached: pick('cache_read_input_tokens', 'cached_input_tokens', 'cache_read_tokens', 'cachedReadTokens'),
    reasoning: pick('reasoning_output_tokens', 'thinking_tokens', 'reasoningTokens') ?? raw.output_tokens_details?.thinking_tokens };
  return Object.values(usage).some((value) => value !== undefined)
    ? Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined)) : undefined;
}

// Names CLIs use for tools that run a shell command or change a file.
const SHELL = /^(bash|shell|run_shell_command|run_command|run_terminal_command|run_terminal_cmd|windows_run_command|windows_run_shell_command|exec(_command)?|terminal)$/i;
const EDIT = /^(edit|write|multiedit|notebookedit|write_file|write_to_file|windows_write_file|windows_edit_file|replace|replace_file_content|multi_replace_file_content|windows_replace_file_content|edit_file|sed_file|apply_patch|windows_apply_patch|str_replace\w*)$/i;

class Record {
  constructor() {
    this.items = [];
    this.byId = new Map();
    this.dropped = 0;
  }

  add(item, id) {
    if (id !== undefined && this.byId.has(id)) return Object.assign(this.byId.get(id), item);
    // Keep the newest work visible: evict the oldest entry instead of refusing new ones. Dropping new
    // events made a long step look frozen at its first 300 items even while it was still progressing.
    if (this.items.length >= MAX_ITEMS) {
      const oldest = this.items.shift();
      if (oldest) {
        for (const [key, value] of this.byId) {
          if (value === oldest) { this.byId.delete(key); break; }
        }
      }
      this.dropped += 1;
    }
    this.items.push(item);
    if (id !== undefined) this.byId.set(id, item);
    return item;
  }

  // A tool call, filed as a command, a file change or a generic tool depending on what it does.
  // The vendor's own tool name stays on the item (tool), so the conversation can be drawn the way that CLI draws it.
  tool(id, name, input, extra = {}) {
    const own = { tool: clip(name, 80), ...extra };
    if (SHELL.test(name)) return this.add({ kind: 'command', command: brief(input), status: 'running', ...own,
      ...(input && typeof input === 'object' && typeof input.description === 'string' && { description: clip(input.description, 200) }),
      ...(input?.run_in_background === true && { background: true }),
      ...(/^windows_/i.test(name) && { location: 'local' }) }, id);
    if (EDIT.test(name)) return this.add({ kind: 'edit', files: [{ path: brief(input), change: name, ...editLines(input) }], status: 'running', ...own }, id);
    if (/^todowrite$/i.test(name) && Array.isArray(input?.todos)) {
      return this.add({ kind: 'plan', steps: input.todos.slice(0, 30).map((todo) => ({ text: clip(todo.content || todo.activeForm, 200),
        done: todo.status === 'completed', active: todo.status === 'in_progress' })), ...own }, id);
    }
    if (/search|fetch|grep|glob/i.test(name) && /web|google|fetch/i.test(name)) return this.add({ kind: 'search', text: brief(input), status: 'running', ...own }, id);
    return this.add({ kind: 'tool', name: clip(name, 80), input: brief(input), status: 'running', ...own }, id);
  }

  result(id, output, failed, exitCode, durationMs) {
    const item = this.byId.get(id);
    if (!item) return;
    if (Number.isFinite(durationMs)) item.durationMs = Math.round(durationMs);
    if (item.kind === 'command' || item.kind === 'tool' || item.kind === 'search') {
      item.output = tailClip(output);
      item.status = failed ? 'failed' : 'completed';
      if (Number.isFinite(exitCode)) item.exitCode = exitCode;
    } else {
      if (item.status) item.status = failed ? 'failed' : 'completed';
      if (failed) item.error = clip(output, 600);
    }
  }

  message(text, append = false) {
    const last = this.items.at(-1);
    if (append && last?.kind === 'message') last.text = clip(last.text + text);
    else if (text.trim()) this.add({ kind: 'message', text: clip(text) });
  }

  thinking(text, append = false) {
    const last = this.items.at(-1);
    if (append && last?.kind === 'thinking') last.text = clip(last.text + text);
    else if (text.trim()) this.add({ kind: 'thinking', text: clip(text) });
  }
}

const readers = {
  // codex exec --json: item.started / item.updated / item.completed carry one item each, updated in place.
  codex(event, record) {
    if (event.type === 'thread.started') { record.add({ kind: 'session', vendor: 'codex', session: clip(event.thread_id, 80) }); return; }
    if (event.type === 'turn.completed') { record.add({ kind: 'turn', vendor: 'codex', usage: turnUsage(event.usage) }); return; }
    if (event.type === 'error' && /reconnect|retry/i.test(String(event.message || ''))) {
      const match = /(\d+)\s*\/\s*(\d+)/.exec(event.message);
      record.add({ kind: 'retry', vendor: 'codex', reason: clip(event.message, 300), ...(match && { attempt: Number(match[1]), max: Number(match[2]) }) });
      return;
    }
    if (event.type === 'error' || event.type === 'turn.failed') {
      record.add({ kind: 'error', text: clip(event.message || event.error?.message || 'error', 600) });
      return;
    }
    const item = event.item;
    if (!item || !String(event.type).startsWith('item.')) return;
    const id = 'codex:' + item.id;
    switch (item.type) {
      case 'reasoning': record.add({ kind: 'thinking', text: clip(item.text) }, id); break;
      case 'agent_message': record.add({ kind: 'message', text: clip(item.text) }, id); break;
      case 'command_execution': record.add({ kind: 'command', tool: 'exec', command: clip(item.command, 600), output: tailClip(item.aggregated_output),
        exitCode: item.exit_code ?? undefined, status: item.status === 'in_progress' ? 'running' : item.status }, id); break;
      case 'file_change': record.add({ kind: 'edit', files: (item.changes || []).slice(0, 40).map((change) =>
        ({ path: clip(change.path, 300), change: change.kind })), status: item.status }, id); break;
      case 'mcp_tool_call': record.add({ kind: 'tool', name: clip([item.server, item.tool].filter(Boolean).join('.'), 80),
        input: brief(item.arguments), output: tailClip(item.result?.content ? textOf(item.result.content) : item.error?.message),
        status: item.status }, id); break;
      case 'web_search': record.add({ kind: 'search', text: clip(item.query, 300) }, id); break;
      case 'todo_list': record.add({ kind: 'plan', steps: (item.items || []).slice(0, 30).map((step) =>
        ({ text: clip(step.text, 200), done: Boolean(step.completed) })) }, id); break;
      case 'error': record.add({ kind: 'error', text: clip(item.message, 600) }, id); break;
      // The CLI summarised older turns to free context (上下文压缩).
      case 'context_compaction': case 'contextCompaction': case 'compaction': record.add({ kind: 'compaction', text: '已压缩较早的对话' }, id); break;
      default: break;
    }
  },

  // claude -p --output-format stream-json: assistant messages hold thinking, text and tool_use blocks;
  // the following user message holds the tool_result for each tool_use.
  claude(event, record) {
    const blocks = event.message?.content;
    if (event.type === 'assistant' && Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block.type === 'thinking') record.thinking(block.thinking || '');
        else if (block.type === 'text') record.message(block.text || '');
        else if (block.type === 'tool_use') record.tool('claude:' + block.id, block.name, block.input);
      }
    } else if (event.type === 'user' && Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block.type === 'tool_result') record.result('claude:' + block.tool_use_id, textOf(block.content), block.is_error);
      }
    } else if (event.type === 'system' && event.subtype === 'init') {
      record.add({ kind: 'session', vendor: 'claude', model: clip(event.model, 80), session: clip(event.session_id, 80) });
    } else if (event.type === 'system' && event.subtype === 'api_retry') {
      record.add({ kind: 'retry', vendor: 'claude', attempt: event.attempt, max: event.max_retries, delayMs: event.retry_delay_ms,
        reason: clip([event.error_status, event.error].filter(Boolean).join(' '), 300) });
    } else if (event.type === 'system' && ['task_started', 'task_updated', 'task_notification'].includes(event.subtype) && event.task_id) {
      // Background tasks (a Bash call moved to the background, a sub-agent): Claude Code lists them under the prompt.
      const id = 'claude-task:' + event.task_id;
      const known = record.byId.get(id);
      record.add({ kind: 'background', vendor: 'claude', text: clip(event.description || event.summary || known?.text || event.task_type, 300),
        taskType: event.task_type || known?.taskType,
        status: event.subtype === 'task_notification' ? (event.status || 'completed') : known?.status || 'running',
        ...((event.is_backgrounded || event.patch?.is_backgrounded || known?.backgrounded) && { backgrounded: true }),
        ...(Number.isFinite(event.duration_ms) && { durationMs: event.duration_ms }) }, id);
    } else if (event.type === 'result' && !event.is_error) {
      record.add({ kind: 'turn', vendor: 'claude', durationMs: event.duration_ms, apiMs: event.duration_api_ms, turns: event.num_turns,
        costUsd: event.total_cost_usd, usage: turnUsage(event.usage) });
    } else if (event.type === 'system' && event.subtype === 'compact_boundary') {
      // Claude Code compacted the conversation (auto when the context filled up, or /compact).
      const meta = event.compact_metadata || {};
      record.add({ kind: 'compaction', text: (meta.trigger === 'manual' ? '手动' : '自动') + '压缩上下文' +
        (Number.isFinite(meta.pre_tokens) ? `（压缩前约 ${Math.round(meta.pre_tokens / 1000)}k tokens）` : '') });
    } else if (event.type === 'result' && event.is_error) {
      record.add({ kind: 'error', text: clip(event.result || event.subtype || 'error', 600) });
    }
  },

  // gemini --output-format stream-json: message (with delta), tool_use / tool_result pairs, error.
  gemini(event, record) {
    if (event.type === 'message' && event.role === 'assistant') record.message(textOf(event.content), event.delta === true);
    else if (event.type === 'thought' || event.type === 'thinking') record.thinking(textOf(event.content ?? event.text ?? event.subject), event.delta === true);
    else if (event.type === 'tool_use') record.tool('gemini:' + event.tool_id, event.tool_name || 'tool', event.parameters);
    else if (event.type === 'tool_result') record.result('gemini:' + event.tool_id, event.output ?? event.error?.message, event.status === 'error');
    else if (event.type === 'error') record.add({ kind: 'error', text: clip(event.message || textOf(event.error), 600) });
  },

  // Antigravity CLI (agy) --output-format stream-json: an init line, then step_update entries. Tool steps name
  // the tool and its parameters while ACTIVE and carry the output when DONE; the reply streams as text_delta on
  // an agent_response step, and result.response repeats the complete reply once at the end.
  antigravity(event, record) {
    if (event.event === 'init') {
      record.add({ kind: 'session', vendor: 'antigravity', session: clip(event.conversation_id, 80) });
      return;
    }
    if (event.event === 'result') {
      const result = event.result || {};
      record.add({ kind: 'turn', vendor: 'antigravity', durationMs: Number.isFinite(result.duration_seconds) ? Math.round(result.duration_seconds * 1000) : undefined,
        turns: result.num_turns, usage: turnUsage(result.usage), status: result.status });
      const text = event.result?.response;
      const spoken = record.items.filter((item) => item.kind === 'message').map((item) => item.text).join('').trim();
      if (typeof text === 'string' && text.trim() && spoken !== text.trim()) record.message(text);
      if (event.result?.status && /fail|error/i.test(event.result.status)) {
        record.add({ kind: 'error', text: clip(event.result.status, 600) });
      }
      return;
    }
    const step = event.step_update;
    if (!step) return;
    if (step.step_type === 'tool' && step.tool_name === 'update_steps' && Array.isArray(step.tool_info?.parameters?.steps)) {
      // Antigravity's own task list, shown at the top of its conversation.
      record.add({ kind: 'plan', vendor: 'antigravity', tool: 'update_steps', steps: step.tool_info.parameters.steps.slice(0, 30)
        .map((item) => ({ text: clip(item.title, 200), done: item.status === 'completed', active: item.status === 'in_progress' })) },
      'antigravity-plan');
    } else if (step.step_type === 'tool') {
      const id = 'antigravity:' + step.step_index;
      const tool = unwrapTool(step.tool_name || 'tool', step.tool_info?.parameters);
      record.tool(id, tool.name, tool.input);
      if (step.state !== 'ACTIVE') {
        const output = step.tool_info?.output ?? '';
        const match = /Command exited with code (\d+)/i.exec(output);
        const exitCode = match ? Number(match[1]) : undefined;
        record.result(id, output, /fail|error|cancel/i.test(step.state || '') || (exitCode !== undefined && exitCode !== 0), exitCode,
          Number.isFinite(step.duration_seconds) ? step.duration_seconds * 1000 : undefined);
      }
    } else if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
      record.message(step.text_delta, true);
    }
  },
};

// CLIs described by configuration (Antigravity) and anything unrecognised: keep whatever text an event carries.
function generic(event, record) {
  const type = String(event.type || event.event || '');
  const text = [event.text, event.content, event.delta, event.message, event.response, event.result?.response]
    .map((value) => typeof value === 'string' ? value : Array.isArray(value) ? textOf(value) : '').find((value) => value.trim());
  if (/error/i.test(type) || event.result?.error) {
    record.add({ kind: 'error', text: clip(text || textOf(event.error ?? event.result?.error), 600) });
  } else if (/thought|thinking|reason/i.test(type)) record.thinking(text || '', /delta/i.test(type) || event.delta === true);
  else if (/tool/i.test(type) && /result|output|response/i.test(type)) {
    record.result('generic:' + (event.tool_id ?? event.id ?? event.call_id), event.output ?? text, event.status === 'error');
  } else if (/tool|call|function/i.test(type) && (event.name || event.tool_name || event.tool)) {
    record.tool('generic:' + (event.tool_id ?? event.id ?? event.call_id), event.name || event.tool_name || event.tool,
      event.input ?? event.parameters ?? event.arguments ?? event.args);
  } else if (text) record.message(text, event.delta === true || /delta|chunk/i.test(type));
}

function parseActivity(provider, log) {
  const record = new Record();
  let plain = '';
  for (const line of log.split('\n')) {
    const space = line.indexOf(' ');
    if (space < 0) continue;
    const channel = line.slice(0, space);
    const body = line.slice(space + 1);
    if (channel !== 'stdout') continue;   // stderr is CLI chatter; failures reach the person through the step error
    let event;
    try { event = JSON.parse(body); } catch { event = undefined; }
    if (!event || typeof event !== 'object') {
      plain += body + '\n';
      continue;
    }
    if (plain) { record.message(plain); plain = ''; }
    (readers[provider] || generic)(event, record);
  }
  if (plain) record.message(plain);
  return { items: record.items, dropped: record.dropped };
}

// Grok Build prints only its final text in group steps (--output-format plain); everything else it did is in its own
// session file (ACP session/update lines): thinking, each tool with its label and output, retries, and the turn's
// token use. Read from there (2026-12-03: a 17-minute research step showed 4 lines; it had made 35 tool calls).
function grokUpdates(text, record = new Record()) {
  let first = true;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const update = entry?.params?.update;
    if (!update || typeof update !== 'object') continue;
    const at = Number.isFinite(entry.timestamp_us) ? Math.round(entry.timestamp_us / 1000) : Number.isFinite(entry.timestamp) ? entry.timestamp * 1000 : undefined;
    const kind = update.sessionUpdate;
    const said = update.content?.type === 'text' ? String(update.content.text || '') : '';
    if (kind === 'user_message_chunk') {
      // The step's own prompt is the lead's brief, shown already; later ones are the person's or the lead's words.
      if (first) { first = false; continue; }
      const last = record.items.at(-1);
      if (last?.kind === 'user') last.text = clip(last.text + said);
      else if (said.trim()) record.add({ kind: 'user', text: clip(said), at });
    } else if (kind === 'agent_thought_chunk') {
      first = false;
      const last = record.items.at(-1);
      if (last?.kind === 'thinking') last.text = clip(last.text + said); else if (said.trim()) record.add({ kind: 'thinking', text: clip(said), at });
    } else if (kind === 'agent_message_chunk') {
      first = false;
      const last = record.items.at(-1);
      if (last?.kind === 'message') last.text = clip(last.text + said); else if (said.trim()) record.add({ kind: 'message', text: clip(said), at });
    } else if (kind === 'tool_call' && update.toolCallId) {
      first = false;
      const meta = update._meta?.['x.ai/tool'] || {};
      const name = meta.name || update.title || 'tool';
      const input = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
      const web = update.kind === 'search' || input.variant === 'WebSearch' || /web_search|search_web/i.test(name);
      // use_tool wraps a tool Grok found with search_tool (AgentDesk's own): show the real tool and its arguments.
      const inner = name === 'use_tool' && typeof input.tool_name === 'string';
      const item = record.tool('grok:' + update.toolCallId, inner ? input.tool_name.replace(/^agentdesk_windows__/, '') : name,
        inner ? (input.tool_input ?? {}) : input, { vendor: 'grok', label: clip(inner ? '' : meta.label || (web ? 'Web Search' : ''), 60), at });
      if (item && web) Object.assign(item, { kind: 'search', text: clip(input.query || input.search_term || '', 300) });
    } else if (kind === 'tool_call_update' && update.toolCallId) {
      const id = 'grok:' + update.toolCallId;
      const item = record.byId.get(id);
      if (item && update.title && !item.title) item.title = clip(update.title, 300);
      if (['completed', 'failed'].includes(update.status)) {
        const raw = update.rawOutput;
        let output = (update.content || []).map((part) => part?.content?.text || '').join('\n');
        if (!output && raw && Array.isArray(raw.output)) output = Buffer.from(raw.output).toString('utf8');
        if (!output && raw?.Content?.content) output = String(raw.Content.content);
        if (item?.kind === 'search' && raw?.action) {
          // The query and the pages it found arrive with the result.
          if (raw.action.query) item.text = clip(raw.action.query, 300);
          const sources = (raw.action.sources || []).map((source) => source?.url).filter(Boolean);
          if (sources.length) { item.sources = sources.slice(0, 8).map((url) => clip(url, 300)); item.found = sources.length; }
        }
        const exit = Number.isFinite(raw?.exit_code) ? raw.exit_code : Number.isFinite(raw?.exitCode) ? raw.exitCode : undefined;
        record.result(id, output, update.status === 'failed', exit, item?.at && at ? at - item.at : undefined);
      }
    } else if (kind === 'retry_state') {
      record.add({ kind: 'retry', vendor: 'grok', attempt: update.attempt, max: update.max_retries, reason: clip(update.reason, 300), at });
    } else if (kind === 'turn_completed') {
      const usage = update.usage || {};
      record.add({ kind: 'turn', vendor: 'grok', durationMs: usage.apiDurationMs, usage: turnUsage(usage), stop: update.stop_reason,
        costUsd: Number.isFinite(usage.costUsdTicks) ? usage.costUsdTicks / 1e10 : undefined, at });
      first = true;   // the next user message starts a new turn (resumed with guidance)
    }
  }
  return record;
}

// The session files of a Grok step (its current session and the ones it had before), oldest first.
function grokSessionFiles(stateDir, task, step) {
  const { readdirSync, statSync } = require('node:fs');
  const sessions = [...(step.previousSessions || []), step.session].filter((id) => typeof id === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(id));
  if (!sessions.length || !/^[A-Za-z0-9_-]{1,80}$/.test(String(task.owner || ''))) return [];
  const root = path.join(stateDir, 'cli-history', 'adapter-group-' + task.owner, 'grok', '.grok', 'sessions');
  let folders;
  try { folders = readdirSync(root); } catch { return []; }
  const files = [];
  for (const session of sessions) {
    for (const folder of folders) {
      const file = path.join(root, folder, session, 'updates.jsonl');
      try { if (statSync(file).isFile()) { files.push(file); break; } } catch { /* not in this folder */ }
    }
  }
  return files;
}

const stepName = /^[a-z0-9_-]{1,32}$/;

function commandRecords(stateDir, taskId, stepId) {
  const filename = path.join(stateDir, 'logs', taskId, stepId + '.commands.json');
  try { return JSON.parse(readFileSync(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function commandProgress(stateDir, taskId, stepId, validation) {
  if (!stepName.test(stepId || '')) throw new Error('invalid_artifact');
  const filename = path.join(stateDir, 'logs', taskId, stepId + '.commands.json');
  return (run) => {
    const records = commandRecords(stateDir, taskId, stepId);
    const previous = records.find(({ requestId }) => requestId === run.requestId);
    const output = [run.stdout, run.stderr && '[stderr]\n' + run.stderr].filter(Boolean).join('\n');
    const script = typeof run.script === 'string' ? run.script.trim() : '';
    const command = {
      kind: 'command', location: 'local', requestId: run.requestId,
      command: (script && script.split('\n').find((line) => line.trim())?.trim().slice(0, 200)) || previous?.command || run.name,
      ...((script || previous?.script) && { script: script ? script.slice(0, 2000) : previous.script }),
      cwd: run.cwd || previous?.cwd, status: run.state, exitCode: run.code,
      output: tailClip([output || previous?.output, run.error].filter(Boolean).join('\n')),
      ...(run.truncated && { truncated: true }),
      ...(validation && { validation }),
    };
    const temp = filename + '.' + randomUUID();
    writeFileSync(temp, JSON.stringify([...records.filter(({ requestId }) => requestId !== run.requestId), command].slice(-6)),
      { mode: 0o600 });
    renameSync(temp, filename);
  };
}

async function readTail(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, MAX_READ);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    const text = buffer.toString('utf8', 0, bytesRead);
    return size > length ? text.slice(text.indexOf('\n') + 1) : text;
  } finally { await handle.close(); }
}

async function stepActivity(stateDir, task, stepId) {
  // The lead's planning runs as a step of its own (planner / group-planner) that is not in task.steps.
  const step = (task.steps || []).find((candidate) => candidate.id === stepId) ||
    (stepId === 'local-test' && task.command ? { id: stepId, state: task.state } : null) ||
    ((stepId === 'planner' || String(stepId).startsWith('group-planner')) && (task.groupPlan || task.planRaw || task.state === 'planning') ? { id: stepId, role: 'claude', state: task.state === 'planning' ? 'running' : 'completed' } : null);
  if (!step || !stepName.test(stepId)) throw new Error('invalid_artifact');
  let text = '';
  let truncated = false;
  try {
    const file = await open(path.join(stateDir, 'logs', task.id, stepId + '.log'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const { size } = await file.stat();
      const length = Math.min(size, MAX_READ);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, size - length);
      text = buffer.toString('utf8', 0, bytesRead);
      truncated = size > MAX_READ;
      if (truncated) text = text.slice(text.indexOf('\n') + 1);   // drop the partial first line
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let activity = parseActivity(step.role, text);
  if (step.role === 'grok') {
    const files = grokSessionFiles(stateDir, task, step);
    if (files.length) {
      const record = new Record();
      for (const [index, file] of files.entries()) {
        if (index) record.add({ kind: 'session', vendor: 'grok', text: '新会话' });
        try { grokUpdates(await readTail(file), record); } catch { /* unreadable: keep what was read */ }
      }
      if (record.items.length) activity = { items: record.items, dropped: record.dropped, source: 'grok-session' };
    }
  }
  activity.items.push(...commandRecords(stateDir, task.id, stepId));
  return { ...activity, truncated, state: step.state };
}

module.exports = { parseActivity, stepActivity, commandProgress, commandRecords, grokUpdates, grokSessionFiles };
