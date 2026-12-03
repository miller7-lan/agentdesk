const { spawn } = require('node:child_process');
const path = require('node:path');
const { createWriteStream } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { sandboxCommand } = require('./sandbox');
const cliHistory = require('./cli-history');
const { captureClaudeRateLimitEvent } = require('./quotas');

const providers = {
  codex: {
    // --search is a global flag (it must precede `exec`): live web search stays on without a per-call approval.
    args: (prompt, readonly, session) => session
      ? ['--search', 'exec', 'resume', '--json', '-c', 'sandbox_mode=' + JSON.stringify(readonly ? 'read-only' : 'workspace-write'), session, '-']
      : ['--search', 'exec', '--json', '--sandbox', readonly ? 'read-only' : 'workspace-write', '-'],
    session: (event) => event.thread_id,
    output: (event) => event.item?.type === 'agent_message' && event.item.text,
    usage: (event) => event.type === 'turn.completed' && event.usage,
    failure: (event) => event.type === 'turn.failed' && (event.error?.message || 'turn_failed'),
    diagnostic: (event) => event.type === 'error' && event.message,
  },
  claude: {
    args: (_prompt, readonly, session) => [
      '-p', '--verbose', '--output-format', 'stream-json',
      '--permission-mode', readonly ? 'plan' : 'acceptEdits',
      // Web access is read-only, so every step gets it; the plan mode keeps editing tools out of read-only steps.
      '--allowedTools', 'WebSearch,WebFetch,Read,Glob,Grep',
      ...(readonly ? ['--disallowedTools', 'Bash,Write,Edit,NotebookEdit'] : []),
      ...(session ? ['--resume', session] : []),
    ],
    session: (event) => event.session_id,
    output: (event) => event.type === 'result' && event.result,
    usage: (event) => event.type === 'result' && { ...event.usage, cost_usd: event.total_cost_usd },
    failure: (event) => event.type === 'result' && event.is_error && String(event.result || event.subtype || 'error'),
    // The final answer. Claude Code -p keeps running after it while a shell command it moved to the background
    // (a Bash call past its 120 s limit) is still going, so the step would hang until that command ends.
    done: (event) => event.type === 'result',
  },
  grok: {
    args: (prompt, readonly, session, _model, freshSession) => [
      '--no-auto-update', '--output-format', 'plain', '--permission-mode', readonly ? 'dontAsk' : 'acceptEdits',
      '--allow', 'Read', '--allow', 'Grep', '--allow', 'WebSearch', '--allow', 'WebFetch', '--allow', 'Fetch',
      ...(readonly ? ['--deny', 'Edit'] : ['--allow', 'Edit']), '--deny', 'Bash', freshSession ? '--session-id' : '--resume', session, '-p', prompt,
    ],
    plain: true,
    promptArg: true,
  },
  gemini: {
    args: (_prompt, readonly, session) => [
      '--output-format', 'stream-json', '--approval-mode', readonly ? 'default' : 'auto_edit',
      ...(session ? ['--resume', session] : []),
    ],
    session: (event) => event.type === 'init' && event.session_id,
    output: (event) => event.type === 'message' && event.role === 'assistant' && event.content,
    append: (event) => event.delta === true,
    usage: (event) => event.type === 'result' && (event.stats || event.usage),
  },
};

// Reasoning effort per CLI, as each accepts it. Codex: -c model_reasoning_effort; Claude Code: the
// CLAUDE_CODE_EFFORT_LEVEL environment variable (its --effort flag is ignored by some versions); Grok Build:
// --effort. Antigravity has no flag for it (only the interactive /effort); a template may give effortArgs.
// A model may accept fewer levels (agy encodes the level in some model IDs and rejects a conflicting
// --effort), so a model profile's own efforts list wins when it declares one.
const EFFORTS = {
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  grok: ['low', 'medium', 'high', 'xhigh'],
};
const effortsFor = (name, config, model) => {
  const declared = model && config?.profiles?.models?.[model]?.efforts;
  return Array.isArray(declared) ? declared : config?.template?.efforts || EFFORTS[name] || [];
};

// Claude Code's own allow rules for an MCP server. The documented wildcard mcp__<server>__* silently stops
// matching in some versions (e.g. 2.1.198), which under dontAsk denies every call; the bare server name and the
// exact tool names still match, so all three forms are given.
function claudeMcpAllow(server, names = []) {
  return ['mcp__' + server, 'mcp__' + server + '__*', ...names.map((name) => 'mcp__' + server + '__' + name)];
}

// Some Claude Code builds replace rather than extend the list when --allowedTools is repeated. Merge every rule
// into one flag so web access, the sandbox shell and the MCP server's tools stay allowed together.
function addClaudeAllow(args, tools) {
  const at = args.indexOf('--allowedTools');
  if (at < 0 || at + 1 >= args.length) { args.push('--allowedTools', tools.join(',')); return; }
  const rules = String(args[at + 1] || '').split(',').filter(Boolean);
  args[at + 1] = [...new Set([...rules, ...tools])].join(',');
}

// Codex keeps global flags before `exec`; model, effort and MCP settings go after `exec` (or `exec resume`).
function codexSettingsIndex(args) {
  const exec = args.indexOf('exec');
  return exec + (args[exec + 1] === 'resume' ? 2 : 1);
}

const field = (value, dotted) => dotted && String(dotted).split('.').reduce((node, key) => node?.[key], value);
const fill = (list, values) => (list || []).map((arg) => arg.replace(/\{(prompt|model|session)\}/g, (_, key) => values[key] ?? ''));

// A CLI described entirely by configuration, so a new subscription CLI (Antigravity first) can be added
// after checking its flags on the server, without code changes. See orchestrator/OPERATIONS.md.
// Antigravity's own events, filled in when its template does not say: the result event ends the step, and the
// conversation id is taken from the init event already.
function antigravityDefaults(t) {
  const sessions = [].concat(t.sessionField || []);
  return { ...t, doneField: t.doneField === undefined ? 'result' : t.doneField,
    sessionField: sessions.includes('conversation_id') ? sessions : ['conversation_id', ...sessions] };
}

function templateProvider(t) {
  return {
    template: true,
    plain: t.output !== 'jsonl',
    promptArg: t.prompt === 'arg',
    generateSession: t.session === 'generate',
    args: (prompt, readonly, session, model) => [
      ...fill(session ? t.resumeArgs : [], { session }),
      ...fill(readonly ? t.readonlyArgs : t.writeArgs, {}),
      ...fill(model ? t.modelArgs : [], { model }),
      ...fill(t.args, { prompt, session }),
    ],
    // sessionField may list several places; the first present wins (Antigravity: its init event names the
    // conversation at once, the result only at the end, so a step stopped before its answer could not resume it).
    session: (event) => [].concat(t.sessionField).map((name) => field(event, name)).find((value) => typeof value === 'string' && value),
    output: (event) => field(event, t.outputField),
    usage: (event) => field(event, t.usageField),
    failure: (event) => field(event, t.errorField),
    // The event that carries the final answer (doneField, e.g. "result" for Antigravity): the CLI is ended shortly
    // after it, so a command it moved to the background cannot keep the step waiting (2026-12-03, 00:58: Antigravity
    // answered, then waited on a hung background command for its whole timeout).
    ...(t.doneField && { done: (event) => field(event, t.doneField) !== undefined }),
  };
}

// Token counts in whatever shape a CLI reports them, reduced to one shape.
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pick = (...names) => names.map((name) => raw[name]).find((value) => Number.isFinite(value));
  const usage = {
    input: pick('input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokenCount'),
    cachedInput: pick('cached_input_tokens', 'cache_read_input_tokens', 'cachedInputTokens', 'cachedContentTokenCount'),
    cacheWrite: pick('cache_creation_input_tokens'),
    output: pick('output_tokens', 'outputTokens', 'completion_tokens', 'candidatesTokenCount'),
    costUsd: pick('cost_usd', 'total_cost_usd'),
  };
  return Object.values(usage).some((value) => value !== undefined)
    ? Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined)) : null;
}

function addUsage(total, usage) {
  if (!usage) return total;
  const sum = { ...(total || {}) };
  for (const [key, value] of Object.entries(usage)) sum[key] = (sum[key] || 0) + value;
  return sum;
}

// Exit text that means "this CLI cannot work right now" rather than "the task failed".
// Login problems are checked first: an expired session often also mentions limits.
// "Resets in 4h54m26s" (Antigravity) or "try again in 2h 3m" (Codex): how long until the quota returns, in ms.
// A minute is added so the CLI is not asked again just before its quota actually comes back.
function resetDelay(text) {
  const match = /(?:resets? in|try again in)\s*((?:\d+\s*[dhms]\s*)+)/i.exec(String(text || ''));
  if (!match) return null;
  const unit = { d: 86400_000, h: 3600_000, m: 60_000, s: 1000 };
  let ms = 0;
  for (const [, n, u] of match[1].matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(n) * unit[u.toLowerCase()];
  return ms > 0 && ms <= 8 * 86400_000 ? ms + 60_000 : null;
}

function classifyFailure(text) {
  // The CLI's own print-mode deadline fired while the turn was still running. This is distinct from the
  // controller's outer deadline (cli_timeout) and from a network or quota failure: the session is still
  // valid, so the controller may continue the same conversation instead of starting the step over.
  if (/print[ -]?timeout|turn (?:is )?still in progress/i.test(text)) return 'cli_print_timeout';
  if (/not logged in|log ?in required|please (?:log|sign) ?in|unauthori[sz]ed|\b401\b|authentication (?:failed|required)|invalid api key|(?:token|session|credentials?) (?:has )?expired|IneligibleTierError|UNSUPPORTED_CLIENT|client is no longer supported/i.test(text)) return 'cli_auth_required';
  if (/usage limit|rate[ _-]?limit|quota|too many requests|\b429\b|credit balance|usage balance exhausted|limit (?:reached|exceeded)|hit your \d+[ -]hour limit|out of (?:credits|messages)/i.test(text)) return 'cli_quota_exhausted';
  if (/model[_ -]not[_ -]found|unsupported model|(?:requested )?model .{0,120}(?:not available|does not exist)/i.test(text)) return 'cli_model_unavailable';
  if (/\b(?:ECONNRESET|ECONNREFUSED|ENETUNREACH|EAI_AGAIN)\b|connection (?:reset|closed) by peer|network is unreachable/i.test(text)) return 'cli_network_error';
  return null;
}

// Go-style duration (`14m30s`) for CLIs whose print timeout takes one.
function formatDuration(ms) {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return (minutes ? minutes + 'm' : '') + (rest || !minutes ? rest + 's' : '');
}

// The line that explains an exit code. A CLI often writes a useful line ("invalid model selection ...")
// to stderr while the JSON error field only says something generic; picking the first error-like line keeps
// the step's error readable instead of the bare `cli_exit_1`.
function errorDetail(text) {
  const lines = String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);
  return (lines.find((line) => /\b(?:error|invalid|not supported|failed|unknown|unrecognized|denied|unable|cannot|no such|conflicts?)\b/i.test(line))
    || '').replace(/\s+/g, ' ').slice(0, 300);
}

// The person takes over a group step (派遣单聊「终端」, 2026-12-03): the same CLI, folder, sandbox, login and
// conversation as the step, in the CLI's own interactive screen instead of a print run. The step's AgentDesk tools
// (MCP) are not offered: their scope ends with the step's run. Returns what to spawn; the caller gives it a terminal.
function interactiveLaunch({ name, config, cwd, session, readonly, model, effort, gitView, readPaths = [], hidePaths = [], attachmentDirectory, history }) {
  if (!session) throw new Error('takeover_no_session');
  if (effort !== undefined && !effortsFor(name, config, model).includes(effort)) effort = undefined;
  const template = config.template && (name === 'antigravity' ? antigravityDefaults(config.template) : config.template);
  const env = { ...config.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  let args;
  if (template) {
    args = [...fill(template.resumeArgs, { session }), ...fill(readonly ? template.readonlyArgs : template.writeArgs, {}),
      ...fill(model ? template.modelArgs : [], { model }),
      ...(effort ? fill(template.effortArgs, {}).map((arg) => arg.replace('{effort}', effort)) : [])];
  } else if (name === 'codex') {
    args = ['--search', '-c', 'sandbox_mode=' + JSON.stringify(readonly ? 'read-only' : 'workspace-write'),
      ...(readonly ? [] : ['-c', 'sandbox_workspace_write.network_access=true']),
      ...(model ? ['-c', 'model=' + JSON.stringify(model)] : []),
      ...(effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []), 'resume', session];
  } else if (name === 'claude') {
    args = ['--resume', session, '--permission-mode', readonly ? 'plan' : 'acceptEdits', ...(model ? ['--model', model] : [])];
    for (const folder of [...readPaths, ...(attachmentDirectory ? [attachmentDirectory] : [])]) args.push('--add-dir', folder);
    if (effort) env.CLAUDE_CODE_EFFORT_LEVEL = effort;
  } else if (name === 'grok') {
    args = ['--no-auto-update', '--resume', session, ...(readonly ? [] : ['--permission-mode', 'acceptEdits']),
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
  } else throw new Error(name + '_takeover_not_supported');
  if (gitView) { env.GIT_WORK_TREE = cwd; env.GIT_OPTIONAL_LOCKS = '0'; }
  const sandboxed = Boolean(config.sandbox) && name !== 'codex';
  const launch = sandboxed
    ? sandboxCommand(config.bin, args, { bin: config.sandbox.bin, cwd, home: env.HOME, gitView, writable: !readonly,
      hide: [config.sandbox.stateDir], hideDefaults: config.sandbox.hideDefaults, sockets: [],
      extraReadOnly: [...(attachmentDirectory ? [attachmentDirectory] : []), ...readPaths], mask: hidePaths })
    : { command: config.bin, args };
  if (sandboxed && env.HOME && config.sandbox.stateDir) {
    const key = typeof history === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(history) ? history : 'default';
    const root = path.join(config.sandbox.stateDir, 'cli-history', 'adapter-' + key, name);
    try { cliHistory.adopt(name, env.HOME, root, session); } catch {}
    launch.args.splice(launch.args.indexOf('--chdir'), 0, ...cliHistory.bwrapArgs(cliHistory.binds(name, env.HOME, root)));
  }
  // Codex asks in its own screen whether to trust a new folder, and reads the answer only from its config file (not
  // from -c): the step's working folder is AgentDesk's own copy, so agentdesk-cli.js trusts it there while it runs.
  return { command: launch.command, args: launch.args, cwd, env, ...(name === 'codex' && env.HOME && { codexTrust: cwd }) };
}

async function runAdapter({ name, config, cwd, prompt, readonly, timeout, printTimeoutMs, signal, log, onSession, onSpawn, session, model, effort, mcp, attachmentDirectory, gitView, readPaths = [], hidePaths = [], history }) {
  if (effort !== undefined && !effortsFor(name, config, model).includes(effort)) effort = undefined;   // never pass an unknown level
  if (signal.aborted) throw signal.reason;
  const provider = config.template
    ? templateProvider(name === 'antigravity' ? antigravityDefaults(config.template) : config.template)
    : providers[name];
  if (!provider) throw new Error(name + '_not_supported');
  const freshSession = !session && ((provider.plain && !provider.template) || provider.generateSession);
  if (freshSession) {
    session = randomUUID();
    onSession(session);
  }
  const args = provider.args(prompt, readonly, session, model, freshSession);
  // The CLI's own print deadline must end before the controller's outer timeout, so the child can exit
  // cleanly and its session can be resumed instead of being killed as cli_timeout.
  if (printTimeoutMs) {
    const text = formatDuration(printTimeoutMs);
    const equals = args.findIndex((arg) => String(arg).startsWith('--print-timeout='));
    if (equals >= 0) args[equals] = '--print-timeout=' + text;
    const at = args.indexOf('--print-timeout');
    if (at >= 0 && at + 1 < args.length && !String(args[at + 1]).startsWith('--')) args[at + 1] = text;
    else if (at >= 0) args.splice(at + 1, 0, text);
    for (let index = 0; index < args.length; index += 1) if (args[index] === '{printTimeout}') args[index] = text;
  }
  // In the sandbox these CLIs may run shell commands, as Codex does in its own sandbox.
  const sandboxed = Boolean(config.sandbox) && name !== 'codex';
  if (sandboxed && name === 'grok' && !provider.template) {
    const deny = args.findIndex((arg, index) => arg === 'Bash' && args[index - 1] === '--deny');
    if (deny > 0) args.splice(deny - 1, 2, '--allow', 'Bash');
  }
  // Claude gets what Grok and Codex have: a shell and sub-agents in every step. In the sandbox a read-only
  // step's folder is mounted read-only, so the shell cannot change it; plan mode would refuse the shell.
  if (sandboxed && name === 'claude' && !provider.template) {
    addClaudeAllow(args, ['Bash', 'BashOutput', 'KillShell', 'Task', 'Agent']);
    if (readonly) {
      const mode = args.indexOf('--permission-mode');
      args[mode + 1] = 'dontAsk';
      const deny = args.indexOf('--disallowedTools');
      args[deny + 1] = 'Write,Edit,NotebookEdit';
    }
  }
  // Codex's workspace-write sandbox has no network by default; the other CLIs' sandbox shares it.
  if (name === 'codex' && !provider.template && !readonly) {
    args.splice(codexSettingsIndex(args), 0, '-c', 'sandbox_workspace_write.network_access=true');
  }
  // Folders the CLI reads besides its working folder (the person's home, mounted read-only): Claude Code reads
  // outside its working folder only where it is told to.
  if (name === 'claude' && !provider.template) for (const folder of readPaths) args.push('--add-dir', folder);
  if (name === 'gemini' && !provider.template) {
    if (!readonly && !config.writePolicy) throw new Error('provider_write_not_enabled');
    args.push('--admin-policy', readonly ? config.reviewPolicy : config.writePolicy);
  }
  if (model && !provider.template) {
    if (name === 'codex') {
      args.splice(codexSettingsIndex(args), 0, '-c', 'model=' + JSON.stringify(model));
    } else {
      args.unshift('--model', model);
    }
  }
  const env = { ...config.env };
  // The MCP server runs as a child of the CLI, so this path reaches it through the environment.
  if (gitView) { env.GIT_WORK_TREE = cwd; env.GIT_OPTIONAL_LOCKS = '0'; }
  if (mcp?.receipts) env.AGENTDESK_MCP_RECEIPTS = mcp.receipts;
  if (mcp?.scope) env.AGENTDESK_MCP_SCOPE = mcp.scope;
  if (effort) {
    if (provider.template) args.unshift(...fill(config.template.effortArgs, {}).map((arg) => arg.replace('{effort}', effort)));
    else if (name === 'codex') args.splice(codexSettingsIndex(args), 0, '-c', 'model_reasoning_effort=' + JSON.stringify(effort));
    else if (name === 'claude') env.CLAUDE_CODE_EFFORT_LEVEL = effort;
    else if (name === 'grok') args.unshift('--effort', effort);
  }
  // The attachments sit outside the step's working folder; Claude Code reads outside it only from added folders.
  if (attachmentDirectory && name === 'claude' && !provider.template) args.unshift('--add-dir', attachmentDirectory);
  if (name === 'antigravity' && provider.template && mcp) {
    env.AGENTDESK_MCP_SOCKET = mcp.socket;
    env.AGENTDESK_MCP_CAPABILITY = mcp.capability;
  }
  if (name === 'antigravity' && provider.template) {
    // The same permission set as a single chat: web reading is always on, the CLI's own file and shell tools are
    // on only inside the sandbox, and writing is allowed only for a write step. execute_url is allowed like the other
    // members' web reading (ROLLOUT-2026-11-22 §5). agy --help names no sub-agent permission, so none is added.
    const allow = [
      ...(mcp ? ['mcp(agentdesk_windows/*)',
        ...require('./mcp').toolsFor(mcp.scope).map(({ name }) => `mcp(agentdesk_windows/${name})`)] : []),
      'read_url(*)', 'search_web(*)', 'execute_url(*)',
      ...(sandboxed ? ['read_file(*)', 'command(*)'] : []),
      ...(sandboxed && !readonly ? ['write_file(*)'] : []),
    ];
    const deny = [
      ...(sandboxed ? [] : ['read_file(*)', 'command(*)']),
      ...(readonly ? ['write_file(*)'] : []),
    ];
    args.unshift('--settings', JSON.stringify({ permissions: { allow, deny, ask: [] } }));
  }
  if (mcp && !provider.template && name !== 'gemini') {
    // The scope goes as an argument: Codex starts MCP servers with a fixed environment, so AGENTDESK_MCP_SCOPE never
    // reached it and its steps had no local_shell_run (2026-12-03). mcp.js takes the argument first.
    const server = { command: process.execPath, args: [require.resolve('./mcp'), mcp.socket, mcp.capability, ...(mcp.scope ? [mcp.scope] : [])] };
    if (name === 'codex') {
      args.splice(codexSettingsIndex(args), 0,
        '-c', 'mcp_servers.agentdesk_windows.command=' + JSON.stringify(server.command),
        '-c', 'mcp_servers.agentdesk_windows.args=' + JSON.stringify(server.args),
        '-c', 'mcp_servers.agentdesk_windows.default_tools_approval_mode="writes"');
      // A group step's tools are the ones its scope allows, and the service checks every call against the step's
      // access. Codex runs with approval policy never, so a tool left at "writes" fails as "requires approval"
      // (2026-12-03: the publish step's first local_shell_run). Like Claude's allow list: every tool of the scope.
      if (mcp.scope && mcp.scope !== 'direct-project') {
        for (const { name: tool } of require('./mcp').toolsFor(mcp.scope)) {
          args.splice(codexSettingsIndex(args), 0, '-c', `mcp_servers.agentdesk_windows.tools.${tool}.approval_mode="approve"`);
        }
      }
      // Direct edits of the person's project are approved by the plan already; Codex should not stop to ask per file.
      if (mcp.scope === 'direct-project') {
        for (const tool of ['windows_write_file', 'windows_edit_file', 'windows_write_files_batch']) {
          args.splice(codexSettingsIndex(args), 0, '-c', `mcp_servers.agentdesk_windows.tools.${tool}.approval_mode="approve"`);
        }
      }
    } else if (name === 'claude') {
      args.push('--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { agentdesk_windows: server } }));
      addClaudeAllow(args, claudeMcpAllow('agentdesk_windows', require('./mcp').toolsFor(mcp.scope).map(({ name }) => name)));
    } else {
      env.AGENTDESK_MCP_SOCKET = mcp.socket;
      env.AGENTDESK_MCP_CAPABILITY = mcp.capability;
      args.unshift('--allow', 'MCPTool(agentdesk_windows__*)');
    }
  }
  const launch = sandboxed
    ? sandboxCommand(config.bin, args, { bin: config.sandbox.bin, cwd, home: env.HOME, gitView, writable: !readonly,
      hide: [config.sandbox.stateDir], hideDefaults: config.sandbox.hideDefaults, sockets: mcp ? [mcp.socket] : [],
      extraReadOnly: [...(attachmentDirectory ? [attachmentDirectory] : []), ...readPaths], mask: hidePaths })
    : { command: config.bin, args };
  // Group steps keep their CLI conversations per device that started the task (history: 'group-<bridge>'); a caller
  // that names no history (the WeChat assistant) gets its own 'default' one. Neither sees single chats' (cli-history.js).
  if (sandboxed && env.HOME && config.sandbox.stateDir) {
    const key = typeof history === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(history) ? history : 'default';
    const root = path.join(config.sandbox.stateDir, 'cli-history', 'adapter-' + key, name);
    try { cliHistory.adopt(name, env.HOME, root, session); } catch {}
    launch.args.splice(launch.args.indexOf('--chdir'), 0, ...cliHistory.bwrapArgs(cliHistory.binds(name, env.HOME, root)));
  }
  const child = spawn(launch.command, launch.args, {
    cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (child.pid) try { onSpawn?.(child.pid); } catch {}
  const stream = createWriteStream(log, { flags: 'a', mode: 0o600 });
  stream.on('error', () => {});
  const secrets = Object.entries(config.env).filter(([key, value]) => /KEY|TOKEN|SECRET/i.test(key) && value)
    .map(([, value]) => value);
  if (mcp) secrets.push(mcp.capability);
  const redact = (line) => secrets.reduce((safe, secret) => safe.replaceAll(secret, '<redacted>'), String(line));
  let killTimer;
  let stopped;
  let output = '';
  let bytes = 0;
  let usage = null;
  let failure = null;
  let tail = '';                // last lines of both streams, used to tell quota and login errors apart
  let finishTimer;              // started by the final answer: leftover background commands must not hold the step
  const FINISHED = Symbol('finished');
  function terminate(reason) {
    if (stopped) return;
    stopped = reason;
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGTERM'); } catch {}
    killTimer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }, 3000);
  }
  const timer = setTimeout(() => terminate(new Error('cli_timeout')), timeout);
  const abort = () => terminate(signal.reason ?? new Error('cancelled'));
  signal.addEventListener('abort', abort, { once: true });
  for (const [channel, input] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    createInterface({ input }).on('line', (line) => {
      const safe = redact(line);
      bytes += Buffer.byteLength(safe);
      if (bytes > 4 * 1024 * 1024) {
        terminate(new Error('cli_output_limit'));
        return;
      }
      stream.write(channel + ' ' + safe + '\n');
      if (channel === 'stderr' || provider.plain) tail = (tail + safe + '\n').slice(-4000);   // JSON output holds the model's own text
      if (channel === 'stderr' && /permission required:.*was not run.*headless run cannot ask for approval/i.test(safe)) {
        failure = /permission required:\s*Fetch\b/i.test(safe) ? 'cli_tool_permission_required:fetch'
          : /permission required:\s*Execute\b/i.test(safe) ? 'cli_tool_permission_required:shell' : 'cli_tool_permission_required';
      }
      if (channel === 'stderr') return;
      if (provider.plain) {
        output = (output + safe + '\n').slice(-12000);
        return;
      }
      try {
        const event = JSON.parse(line);
        // Claude tasks report the account's limits too, so the quota snapshot also stays live between direct chats.
        if (name === 'claude' && config.quotaFile && event.type === 'rate_limit_event') {
          captureClaudeRateLimitEvent(config.quotaFile, event.rate_limit_info).catch(() => {});
        }
        const id = provider.session(event);
        if (typeof id === 'string') onSession(id);
        const message = provider.output(event);
        if (typeof message === 'string') output = (provider.append?.(event) ? output + redact(message) : redact(message)).slice(0, 12000);
        usage = addUsage(usage, normalizeUsage(provider.usage?.(event)));
        const diagnostic = provider.diagnostic?.(event);
        if (typeof diagnostic === 'string') tail = (tail + redact(diagnostic) + '\n').slice(-4000);
        const failed = provider.failure?.(event);
        if (failed) failure = redact(failed);
        if (provider.done?.(event) && !finishTimer) finishTimer = setTimeout(() => terminate(FINISHED), DONE_GRACE_MS);
      } catch {}
    });
  }
  child.stdin.on('error', () => {});
  child.stdin.end(provider.promptArg ? undefined : prompt);
  try {
    const [exitCode] = await once(child, 'close');
    if (stopped && stopped !== FINISHED) throw stopped;
    // Ended by us after the final answer: the exit code is the signal's, the answer itself decides.
    const code = stopped === FINISHED ? 0 : exitCode;
    if (code !== 0 || failure) {
      const kind = failure?.startsWith('cli_tool_permission_required') ? failure : classifyFailure((failure || '') + '\n' + tail);
      const retryAfterMs = kind === 'cli_quota_exhausted' ? resetDelay((failure || '') + '\n' + tail) : null;
      const label = kind || (code !== 0 ? 'cli_exit_' + code : 'cli_reported_error');
      // Keep the raw sentence when it explains the exit code; it is redacted already.
      const detail = failure && failure !== label ? failure.trim() : errorDetail(tail);
      throw Object.assign(new Error(detail && detail !== label ? label + ': ' + detail.slice(0, 300) : label),
        { code: label, provider: name, usage, ...(retryAfterMs && { retryAfterMs }) });
    }
    return { output, usage };
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    clearTimeout(finishTimer);
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      // 'close' only means the pipes closed. A CLI that keeps locks in its session folder (Grok) holds them
      // until its whole process group is gone, so a resume started at once fails with "already in use".
      await groupGone(child.pid);
    }
    signal.removeEventListener('abort', abort);
    stream.end();
  }
}

// How long a CLI may keep running after its final answer (to flush its session files) before its group is ended.
const DONE_GRACE_MS = 5000;

async function groupGone(pid, waitMs = 5000) {
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    try { process.kill(-pid, 0); } catch { return true; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

module.exports = { interactiveLaunch,  claudeMcpAllow, EFFORTS, effortsFor, providers, runAdapter, templateProvider, normalizeUsage, addUsage, classifyFailure, resetDelay, formatDuration };
