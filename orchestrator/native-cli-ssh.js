// Native CLI single chats, the computer's side (0.5.0): a plain `ssh -tt agentdesk@vps2 cli …` in a local pseudo-
// terminal, exactly what the person would type in their own terminal. Keystrokes and screen go straight through
// SSH; resizing the local terminal resizes the remote one (SSH window-change). VPS2 runs agentdesk-cli.js for this
// device's "cli" key (never root), which starts the official CLI in this device's project folder there.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { loadPty } = require('./terminal-sessions');
const { SSH, buildSshInvocation, normalizeJump, classifySshFailure } = require('./ssh-options');
const { routeFor } = require('./ssh-route');
const { createWsClient } = require('./ws-client');

const run = promisify(execFile);
const win = process.platform === 'win32';
const bundledKeygen = process.resourcesPath && path.join(process.resourcesPath, 'desktop-backend', 'openssh', 'ssh-keygen.exe');
const KEYGEN = win
  ? bundledKeygen && fs.existsSync(bundledKeygen) ? bundledKeygen : path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe')
  : '/usr/bin/ssh-keygen';
const BUFFER = 768 * 1024;
const hex = (text) => Buffer.from(String(text || 'project'), 'utf8').toString('hex').slice(0, 480);
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const PROVIDERS = new Set(['claude', 'codex', 'grok', 'antigravity']);
// A dropped connection is tried again after these pauses; the CLI on VPS2 ends with it and the next connection
// continues its conversation (agentdesk-cli.js).
const UPLOAD_ERRORS = {
  upload_incomplete: '附件没有完整传到服务器，请重试。',
  upload_too_large: '附件超过 25 MB。',
  upload_request_invalid: '附件上传请求无效（请先更新服务器/ AgentDesk）。',
};
const RETRY = [1000, 2000, 5000, 10_000, 20_000, 30_000];

// resolveRoot(projectId) → this computer's folder of the project, or null: when there is one, the CLI works directly in
// it (served over SFTP for only that folder and mounted on VPS2 as /work/<name>; `mount` in agentdesk-cli.js).
// The whole computer over SFTP, as the signed-in person (the system decides what may be read or written): OpenSSH's
// own sftp-server — bundled with AgentDesk on Windows (most Windows computers have only the OpenSSH client), the
// system's on a Mac. null when there is none (then only the project's folder is served, below).
function computerSftpServer({ platform = process.platform, resources = process.resourcesPath, exists = fs.existsSync } = {}) {
  const candidates = platform === 'win32'
    ? [resources && path.join(resources, 'win32-openssh', 'sftp-server.exe'),
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'sftp-server.exe')]
    : ['/usr/libexec/sftp-server', '/usr/lib/openssh/sftp-server'];
  return candidates.find((file) => file && exists(file)) || null;
}
function serveComputer(server, input, output) {
  const child = spawn(server, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: os.homedir() });
  input.pipe(child.stdin);
  child.stdout.pipe(output);
  child.stdin.on('error', () => {});
  child.on('error', () => { try { output.end(); } catch {} });
  child.on('exit', () => { try { output.end(); } catch {} });
  return { close() { try { child.kill(); } catch {} } };
}

// Serves only `root` (and below) as SFTP: the same server native single chats use for their project folder.
function defaultServeFolder(root, input, output) {
  const { createProjectSftp } = require('./sftp-project-write');
  return createProjectSftp({ root })(input, output);
}

function createNativeCli({ loadConfig, keyFile = path.join(os.homedir(), '.agentdesk', 'keys', 'cli_ed25519'), publicCopy,
  onEvent = () => {}, pty = loadPty(), resolveRoot = () => null, serveFolder = defaultServeFolder, sftpServer = computerSftpServer(),
  clientVersion = '' } = {}) {
  const mounts = new Map();       // projectId -> { root, mode, chats: Set, child, ready, timer, attempt }
  const sessions = new Map();     // key -> { term, buffer, size, state, mode, error, output }
  const emit = (key, event) => { try { onEvent({ key, ...event }); } catch {} };
  const view = (key) => {
    const entry = sessions.get(key);
    return { key, state: entry?.state || 'closed', mode: entry?.mode || null, error: entry?.error || null, exitCode: entry?.exitCode ?? null,
      // The whole computer is mounted in the CLI's sandbox under its own paths: a dropped file is typed as its path.
      computer: Boolean(entry?.request?.includes('pc')), route: socketState?.route || null };
  };
  const setState = (key, entry, state, extra = {}) => { Object.assign(entry, { state, ...extra }); emit(key, { type: 'state', ...view(key) }); };

  async function publicKey() {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(keyFile)) {
      await run(KEYGEN, ['-q', '-t', 'ed25519', '-N', '', '-C', 'agentdesk-cli', '-f', keyFile], { timeout: 10_000, windowsHide: true });
    }
    const { stdout } = await run(KEYGEN, ['-y', '-f', keyFile], { timeout: 10_000, windowsHide: true });
    const key = stdout.trim().split(/\s+/).slice(0, 2).join(' ') + ' agentdesk-cli';
    // A copy of the public half where the person (or an administrator) can find it; the private key stays put.
    if (publicCopy) { try { fs.writeFileSync(publicCopy, key + '\n', { mode: 0o644 }); } catch {} }
    return key;
  }

  function invocation(afterTarget, terminal) {
    const cfg = loadConfig();
    if (!cfg.host) throw new Error('服务器 连接还没配置好。');
    const jump = normalizeJump(cfg.jump, { checkFiles: true });
    const port = cfg.port || 22;
    // The same route record as the other VPS2 connections: direct, or through VPS1 when direct fails.
    const route = routeFor(jump, { host: cfg.host, port });
    const choice = route.routeForAttempt();
    const result = buildSshInvocation({ cfg: { knownHosts: cfg.knownHosts, jump }, key: keyFile, port,
      target: 'agentdesk@' + cfg.host, targetHost: cfg.host, route: choice.route, jump, afterTarget });
    if (terminal) result.args[result.args.indexOf('-T')] = '-tt';
    return { ...result, route, choice };
  }

  // ---- the transport: ssh, or (server.json transport "wss") one WebSocket for everything (ws-client.js) ----
  let socketClient = null;
  let socketState = null;
  function wsClient() {
    const cfg = loadConfig();
    if (cfg.transport !== 'wss') return null;
    const signature = JSON.stringify(cfg.ws);
    if (socketClient?.signature === signature) return socketClient;
    socketClient?.close();
    socketClient = Object.assign(createWsClient({ config: cfg.ws, keyFile, onState: linkChanged }), { signature });
    return socketClient;
  }
  // While the line is down the terminals stay open and continue where they were once it is back.
  function linkChanged(next) {
    socketState = next;
    for (const [key, entry] of sessions) {
      if (!entry.term || entry.closing) continue;
      if (!next.online && entry.state === 'ready') setState(key, entry, 'reconnecting');
      else if (next.online && entry.state === 'reconnecting') setState(key, entry, 'ready');
    }
  }
  function openTerminal(words, { cols, rows }) {
    const ws = wsClient();
    if (ws) return { term: ws.terminal(words, { cols, rows }), noteSuccess() {}, noteFailure() {} };
    const call = invocation(words, true);
    const term = pty.spawn(SSH, call.args, { name: 'xterm-256color', cols, rows, cwd: os.homedir(),
      env: { ...process.env, ...call.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: process.env.LANG || 'en_US.UTF-8' } });
    return { term, noteSuccess: () => call.route.noteSuccess(call.choice.route),
      noteFailure: (stderr) => call.route.noteFailure(call.choice.route, classifySshFailure({ stderr, code: 255, route: call.choice.route })) };
  }
  function openProcess(words, { stdio = ['pipe', 'pipe', 'pipe'] } = {}) {
    const ws = wsClient();
    if (ws) return ws.channel(words);
    const call = invocation(words, false);
    return spawn(SSH, call.args, { windowsHide: true, stdio, env: { ...process.env, ...call.env } });
  }
  // One request and its answer: { stdout, stderr }.
  function runRemote(words, { input, timeout = 20_000, maxBuffer = 4096 } = {}) {
    const ws = wsClient();
    if (ws) return ws.run(words, { input, timeout, maxBuffer });
    const call = invocation(words, false);
    return new Promise((resolve, reject) => {
      const child = execFile(SSH, call.args, { timeout, maxBuffer, windowsHide: true, env: { ...process.env, ...call.env } }, (error, stdout, stderr) => {
        if (!error) { resolve({ stdout, stderr }); return; }
        if (error.code === 255) call.route.noteFailure(call.choice.route, classifySshFailure({ stderr, code: 255, route: call.choice.route }));
        reject(Object.assign(error, { stderr }));
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  }

  // 派遣单聊「终端」: a group step the person took over (服务器: agentdesk-cli.js `step`). No mount, no uploads; the key
  // is provider:step:<task>~<step>, so status/input/resize/close work as for a chat.
  async function openStep({ provider, taskId, stepId, cols = 120, rows = 32 }) {
    if (!PROVIDERS.has(provider) || !/^[0-9a-f-]{36}$/.test(taskId || '') || !/^[\w-]{1,64}$/.test(stepId || '')) throw new Error('cli_request_invalid');
    if (!pty) throw new Error('这台电脑缺少终端组件（node-pty），请安装完整版 AgentDesk。');
    const key = provider + ':step:' + taskId + '~' + stepId;
    const current = sessions.get(key);
    if (current && ['connecting', 'ready', 'reconnecting'].includes(current.state)) return { ...view(key), replay: Buffer.concat(current.buffer) };
    await publicKey();
    const entry = current && !current.closing ? current : { buffer: [], size: 0 };
    Object.assign(entry, { mode: 'write', state: 'connecting', output: '', attempt: 0, closing: false, projectId: 'step',
      request: ['step', taskId, stepId], cols, rows });
    sessions.set(key, entry);
    setState(key, entry, 'connecting');
    connect(key, entry);
    return { ...view(key), replay: null };
  }

  async function open({ provider, chatId, projectId, name, mode = 'write', cols = 120, rows = 32 }) {
    if (!PROVIDERS.has(provider) || !ID.test(chatId || '') || !ID.test(projectId || '')) throw new Error('cli_request_invalid');
    if (!['write', 'read'].includes(mode) && !(mode === 'full' && provider === 'antigravity')) throw new Error('cli_mode_invalid');
    if (!pty) throw new Error('这台电脑缺少终端组件（node-pty），请安装完整版 AgentDesk。');
    const key = provider + ':' + projectId + ':' + chatId;
    const current = sessions.get(key);
    if (current && ['connecting', 'ready', 'reconnecting'].includes(current.state)) return { ...view(key), replay: Buffer.concat(current.buffer) };
    await publicKey();
    const entry = current && !current.closing ? current : { buffer: [], size: 0 };
    let root = null;
    try { root = resolveRoot(projectId); } catch {}
    Object.assign(entry, { mode, state: 'connecting', output: '', attempt: 0, closing: false, projectId,
      // With an sftp-server here the CLI gets the whole computer and starts in the project; otherwise only the
      // project's folder; a project without a folder on this computer works in VPS2's folder for it.
      request: ['cli', provider, chatId, projectId, hex(name), mode,
        ...(root && sftpServer ? ['pc', Buffer.from(root, 'utf8').toString('hex')] : [root ? 'local' : 'vps'])], cols, rows });
    sessions.set(key, entry);
    // This project's own folder first, so the CLI starts in it (a slow or failed mount does not hold the CLI back
    // for long: it retries by itself, and the running CLI sees the folder as soon as it is there).
    if (root) await mountFor(sftpServer ? 'computer' : projectId, root, mode === 'full' ? 'write' : mode, key).catch(() => {});
    sessions.set(key, entry);
    setState(key, entry, 'connecting');
    connect(key, entry);
    return { ...view(key), replay: null };
  }

  function connect(key, entry) {
    let call;
    try { call = openTerminal(entry.request, entry); }
    catch (error) { setState(key, entry, 'failed', { error: error.message }); return; }
    const { term } = call;
    entry.term = term;
    entry.output = '';
    let ready = false;
    let readyAt = 0;
    let tail = '';
    term.onData((text) => {
      entry.outputAt = Date.now();
      const data = Buffer.from(text, 'utf8');
      tail = (tail + text).slice(-2000);
      if (!ready) {
        entry.output = (entry.output + text).slice(-2000);
        // ssh's own refusal arrives on the terminal too: this computer's key is not opened on VPS2 yet.
        if (/Permission denied \(publickey/.test(entry.output)) { entry.notEnabled = true; return; }
        if (/^\s*$/.test(entry.output) || /^(ssh|kex_exchange|Connection |Host key|Warning:)/m.test(entry.output.trim())) return;
        ready = true;
        readyAt = Date.now();
        entry.attempt = 0;
        call.noteSuccess();
        setState(key, entry, 'ready');
      }
      entry.buffer.push(data);
      entry.size += data.length;
      while (entry.size > BUFFER && entry.buffer.length > 1) entry.size -= entry.buffer.shift().length;
      emit(key, { type: 'data', data });
    });
    term.onExit(({ exitCode }) => {
      if (entry.term === term) entry.term = null;
      if (entry.closing) return;
      if (entry.notEnabled) { setState(key, entry, 'not_enabled'); return; }
      // 255 is ssh's own failure (network, route); anything else is the CLI ending on VPS2.
      if (exitCode === 255) {
        if (!ready) call.noteFailure(entry.output);
        // After the short pauses it keeps trying every 30 s for about two hours, unless the server refuses this key.
        if (entry.attempt < RETRY.length + 240) {
          const delay = RETRY[Math.min(entry.attempt++, RETRY.length - 1)];
          setState(key, entry, 'reconnecting', { error: entry.output.trim().split('\n').pop()?.slice(0, 200) || null });
          entry.timer = setTimeout(() => { if (!entry.closing) connect(key, entry); }, delay);
          return;
        }
        setState(key, entry, 'disconnected', { error: entry.output.trim().split('\n').pop()?.slice(0, 200) || 'ssh_failed' });
        return;
      }
      // An error within seconds of the first output is the CLI not starting (VPS2 printed why, then gave up), not the
      // CLI ending: it is shown, and reported, as a failed start.
      const failedStart = !ready || (exitCode !== 0 && Date.now() - readyAt < 10000);
      const lastLine = (ready ? tail : entry.output).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim().split('\n').pop()?.slice(0, 200) || null;
      setState(key, entry, failedStart ? 'failed' : 'exited', { exitCode, ...(failedStart && { error: lastLine }) });
    });
  }

  const live = (key) => {
    const entry = sessions.get(key);
    if (!entry?.term) throw new Error('原生 CLI 未连接。');
    return entry;
  };

  function stopRemote(provider, chatId) {
    if (!PROVIDERS.has(provider) || !ID.test(chatId || '')) return Promise.resolve();
    return new Promise((resolve) => {
      const child = openProcess(['stop', provider, chatId], { stdio: ['ignore', 'ignore', 'ignore'] });
      child.stdin?.end(); child.stdout?.resume(); child.stderr?.resume();
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 15_000);
      child.on('close', () => { clearTimeout(timer); resolve(); });
      child.on('error', () => { clearTimeout(timer); resolve(); });
    });
  }

  async function handoff(fields) {
    const { provider, chatId, projectId, to, target, model = '-', effort = '-' } = fields;
    if (![provider,to].every(p => PROVIDERS.has(p)) || provider === to || ![chatId,projectId,target].every(v => typeof v === 'string' && ID.test(v)) ||
        !/^(?:-|[A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/.test(model) || !['-','low','medium','high','xhigh','max'].includes(effort)) throw Error('handoff_invalid');
    const root = resolveRoot(projectId);
    let changes = '';
    if (root) try {
      const opts = { cwd: root, timeout: 4000, maxBuffer: 256*1024, windowsHide:true };
      const prefix = ['--no-optional-locks','-c','core.fsmonitor=false','-c','core.untrackedCache=false'];
      const status = await run('git',[...prefix,'status','--porcelain'],opts);
      const diff = await run('git',[...prefix,'diff','--no-ext-diff','--no-textconv','--stat'],opts);
      changes = (status.stdout + '\n' + diff.stdout).slice(0,8000);
    } catch {}
    const entry = sessions.get(provider + ':' + projectId + ':' + chatId);
    if (entry) { clearTimeout(entry.timer); entry.attempt = Infinity; }
    for (let attempt = 0;;attempt++) {
      try {
        const reply = JSON.parse((await runRemote(['handoff',provider,chatId,to,target,projectId,model,effort],{ input:changes,timeout:25000,maxBuffer:8192 })
          .catch(err => { throw Object.assign(Error(String(err.stderr || '').trim() || 'ssh_failed'),{ code:err.code }); })).stdout);
        if (!ID.test(reply.chatId) || !ID.test(reply.id)) throw Error('handoff_invalid_response');
        return reply;
      } catch (error) {
        if (error.code !== 255 || attempt >= RETRY.length) throw error;
        await new Promise(resolve => setTimeout(resolve,RETRY[attempt]));
      }
    }
  }

  // The file goes to ssh's stdin from a temporary file, not a pipe: Windows' ssh.exe given a pipe that is already
  // written and closed before the connection is up sent VPS2 nothing (0-byte attachments, 2026-11-30). The size goes
  // along so VPS2 refuses a short or empty file instead of keeping it.
  function upload({ projectId, name, fileName, bytes }) {
    if (!ID.test(projectId || '')) return Promise.reject(new Error('cli_request_invalid'));
    const data = Buffer.from(bytes);
    const words = ['upload', projectId, hex(name), hex(fileName), String(data.length)];
    return new Promise((resolve, reject) => {
      let folder;
      let fd;
      if (!wsClient()) try {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-upload-'));
        const file = path.join(folder, 'data');
        fs.writeFileSync(file, data, { mode: 0o600 });
        fd = fs.openSync(file, 'r');
      } catch (error) {
        if (folder) fs.rmSync(folder, { recursive: true, force: true });
        reject(error);
        return;
      }
      const cleanup = () => {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch {} fd = undefined; }
        try { fs.rmSync(folder, { recursive: true, force: true }); } catch {}
      };
      let child;
      try { child = openProcess(words, { stdio: [fd, 'pipe', 'pipe'] }); }
      catch (error) { cleanup(); reject(error); return; }
      child.stdin?.end(data);
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-1000); });
      child.on('error', (error) => { cleanup(); reject(error); });
      child.on('close', (code) => {
        cleanup();
        const receipt = out.trim();
        // Current servers mount attachments at /uploads; older ones use the project's /work folder.
        if (code === 0 && /^\/(?:uploads|work)\//.test(receipt) && !/[\x00-\x1f\x7f]/.test(receipt)) { resolve(receipt); return; }
        const reason = err.trim().split('\n').pop() || 'upload_failed';
        reject(new Error(UPLOAD_ERRORS[reason] || reason));
      });
    });
  }

  // Group chat in the sandbox (group-transfer.js on VPS2): a start snapshot bundle in, a result bundle out, over this
  // device's own CLI key — the Bridge takes no part. Files go through ssh's stdin/stdout from/to real files (see upload).
  const GROUP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
  const GROUP_ERRORS = {
    bundle_prerequisite_missing: 'bundle_prerequisite_missing', group_workspace_not_allowed: '这台电脑不能使用这个主控工作区。',
    group_result_missing: '结果还没准备好。', group_put_incomplete: '项目快照没有完整传到服务器，请重试。',
    group_request_invalid: '请求无效（请先更新服务器/ AgentDesk）。',
  };
  async function groupTransfer(args, options) {
    const call = invocation(args, false);
    try { return await transferGroupOnce(call, options); }
    catch (error) {
      if (!error.sshFailure || call.choice.route !== 'direct') throw error;
      const retry = invocation(args, false);
      if (retry.choice.route !== 'jump') throw error;
      return transferGroupOnce(retry, options);
    }
  }
  function transferGroupOnce(call, { from, to, timeout = 30 * 60_000 }) {
    return new Promise((resolve, reject) => {
      let input = 'ignore';
      let output = 'pipe';
      const close = () => { for (const fd of [input, output]) if (typeof fd === 'number') { try { fs.closeSync(fd); } catch {} } };
      try {
        if (from) input = fs.openSync(from, 'r');
        if (to) output = fs.openSync(to, 'w', 0o600);
      } catch (error) { close(); reject(error); return; }
      let child;
      try { child = spawn(SSH, call.args, { windowsHide: true, stdio: [input, output, 'pipe'], env: { ...process.env, ...call.env } }); }
      catch (error) { close(); reject(error); return; }
      let out = '';
      let err = '';
      child.stdout?.on('data', (chunk) => { out = (out + chunk).slice(-4000); });
      child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-2000); });
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeout);
      child.on('error', (error) => { clearTimeout(timer); close(); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        close();
        if (code === 0) { resolve(out.trim()); return; }
        const reason = err.trim().split('\n').pop() || 'group_transfer_failed';
        const error = new Error(GROUP_ERRORS[reason] || reason);
        error.code = reason;
        if (code === 255) {
          const failure = classifySshFailure({ stderr: err, code, route: call.choice.route });
          call.route.noteFailure(call.choice.route, failure);
          error.sshFailure = ['transport', 'dns'].includes(failure.kind);
        }
        reject(error);
      });
    });
  }
  async function groupPut({ workspace, taskId, file, verify }) {
    if (!GROUP_NAME.test(workspace || '') || !GROUP_NAME.test(taskId || '')) throw new Error('group_request_invalid');
    if (verify !== undefined && !['auto', 'always', 'never', 'none'].includes(verify)) throw new Error('group_request_invalid');
    const size = fs.statSync(file).size;
    const commit = await groupTransfer(['group-put', workspace, taskId, String(size), ...(verify ? ['verify=' + verify] : [])], { from: file });
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error('group_put_failed');
    return commit;
  }
  // The report of a verification on this computer (GROUP-SSH-BRANCHES §5), for the scheduler.
  async function groupVerify({ workspace, taskId, file }) {
    if (!GROUP_NAME.test(workspace || '') || !GROUP_NAME.test(taskId || '')) throw new Error('group_request_invalid');
    const size = fs.statSync(file).size;
    await groupTransfer(['group-verify', workspace, taskId, String(size)], { from: file, timeout: 120_000 });
  }
  async function groupGet({ workspace, taskId, file }) {
    if (!GROUP_NAME.test(workspace || '') || !GROUP_NAME.test(taskId || '')) throw new Error('group_request_invalid');
    await groupTransfer(['group-get', workspace, taskId], { to: file });
    return file;
  }

  // The `pc` bridge (orchestrator/pc-bridge.js): a plain ssh without a terminal, JSON lines both ways.
  function bridgeProcess() {
    return openProcess(['pcbridge']);
  }

  // ---- the project's own folder on this computer, mounted on VPS2 ----
  function mountFor(projectId, root, mode, key) {
    let mount = mounts.get(projectId);
    if (projectId === 'computer') root = 'computer';     // one mount for all chats of this computer
    if (!mount || mount.root !== root) {
      if (mount) stopMount(mount);
      mount = { projectId, root, mode, chats: new Set(), child: null, ready: null, timer: null, attempt: 0, closing: false };
      mounts.set(projectId, mount);
    }
    mount.chats.add(key);
    if (!mount.child && !mount.timer) startMount(mount);
    return mount.ready;
  }
  function startMount(mount) {
    let resolveReady;
    let rejectReady;
    mount.ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    mount.ready.catch(() => {});
    let child;
    try { child = openProcess(['mount', mount.projectId, mount.mode]); }
    catch (error) { rejectReady(error); retryMount(mount); return; }
    mount.child = child;
    let served = null;
    let errors = '';
    const timer = setTimeout(() => rejectReady(new Error('mount_timeout')), 15_000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => {
      errors = (errors + text).slice(-2000);
      if (errors.includes('AGENTDESK_MOUNTED')) { clearTimeout(timer); mount.attempt = 0; resolveReady(); }
    });
    try { served = mount.projectId === 'computer' ? serveComputer(sftpServer, child.stdout, child.stdin) : serveFolder(mount.root, child.stdout, child.stdin); }
    catch (error) { clearTimeout(timer); rejectReady(error); try { child.kill(); } catch {} }
    child.on('error', () => {});
    child.on('close', () => {
      clearTimeout(timer);
      rejectReady(new Error(errors.trim().split('\n').pop() || 'mount_closed'));
      try { served?.close?.(); } catch {}
      if (mount.child === child) mount.child = null;
      if (!mount.closing && mount.chats.size) retryMount(mount);
    });
  }
  // A failure this computer's own retries did not fix goes to VPS2's repair assistant (0.7.0): a reason code and fixed
  // fields; the error text separately, as untrusted data. At most once per chat and reason in ten minutes.
  const reported = new Map();
  async function reportIncident({ reason, chatId, projectId, exitCode, untrusted }) {
    const key = reason + ':' + chatId;
    if (Date.now() - (reported.get(key) || 0) < 600000) return { ok: true, repeated: true };
    reported.set(key, Date.now());
    const input = JSON.stringify({ clientVersion, os: process.platform, at: new Date().toISOString(),
      ...(Number.isInteger(exitCode) && { exitCode }), untrusted: String(untrusted || '').slice(0, 4096) });
    const { stdout } = await runRemote(['incident', reason, chatId, projectId], { input });
    try { return JSON.parse(stdout); } catch { return { ok: true }; }
  }
  function retryMount(mount) {
    if (mount.closing || mount.timer) return;
    // Three failed mounts in a row: the chats of this mount are reported (the CLI keeps running without the folder).
    if (mount.attempt === 3) {
      for (const chatKey of mount.chats) {
        const [, projectId, chatId] = chatKey.split(':');
        if (ID.test(projectId || '') && ID.test(chatId || '')) reportIncident({ reason: 'cli_mount_failed', chatId, projectId }).catch(() => {});
      }
    }
    const delay = RETRY[Math.min(mount.attempt++, RETRY.length - 1)];
    mount.timer = setTimeout(() => { mount.timer = null; if (!mount.closing && mount.chats.size) startMount(mount); }, delay);
  }
  function stopMount(mount) {
    mount.closing = true;
    clearTimeout(mount.timer);
    try { mount.child?.kill(); } catch {}
    mounts.delete(mount.projectId);
  }
  function releaseMount(key) {
    for (const mount of [...mounts.values()]) {
      if (mount.chats.delete(key) && !mount.chats.size) stopMount(mount);
    }
  }

  return {
    publicKey,
    bridgeProcess,
    // A plain read-only request (update-source.js); null while no server is set up.
    requestProcess: (words) => loadConfig().host ? openProcess(words) : null,
    groupPut,
    groupGet,
    groupVerify,
    async call(op, fields = {}) {
      const key = typeof fields.key === 'string' ? fields.key : fields.provider + ':' + fields.projectId + ':' + fields.chatId;
      switch (op) {
        case 'status': {
          const entry = sessions.get(key);
          return { ...view(key), replay: entry?.buffer.length ? Buffer.concat(entry.buffer) : null };
        }
        case 'handoff-status':
        case 'handoff-resend': {
          const {provider,chatId,projectId}=fields;
          if (!PROVIDERS.has(provider) || ![chatId,projectId].every(v=>typeof v === 'string' && ID.test(v))) throw Error('handoff_invalid');
          return JSON.parse((await runRemote([op,provider,chatId,projectId])).stdout);
        }
        case 'handoff': return handoff(fields);
        case 'step-handback': {
          const { taskId, stepId } = fields;
          if (!/^[0-9a-f-]{36}$/.test(taskId || '') || !/^[\w-]{1,64}$/.test(stepId || '')) throw Error('cli_request_invalid');
          // One retry: a dropped connection (the VPS1 route) is not a refusal. VPS2's own words come back as the error.
          for (let attempt = 1; ; attempt += 1) {
            try {
              return JSON.parse((await runRemote(['step-handback', taskId, stepId])).stdout);
            } catch (error) {
              const said = String(error.stderr || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop() || '';
              if (/^AgentDesk：/.test(said)) throw Error(said.replace(/^AgentDesk：/, ''));
              if (attempt >= 2) throw Error(said || '连不上 服务器');
              await new Promise((resolve) => setTimeout(resolve, 1500));
            }
          }
        }
        case 'incident': {
          const { reason, chatId, projectId } = fields;
          if (!['cli_start_failed', 'handoff_unacked', 'handoff_target_failed'].includes(reason) || ![chatId, projectId].every((value) => typeof value === 'string' && ID.test(value))) throw Error('incident_invalid');
          return reportIncident({ reason, chatId, projectId, exitCode: fields.exitCode, untrusted: fields.untrusted });
        }
        case 'incident-status':
        case 'incident-resolved': {
          const { chatId, outcome } = fields;
          if (typeof chatId !== 'string' || !ID.test(chatId) || (op === 'incident-resolved' && !['ok', 'failed'].includes(outcome))) throw Error('incident_invalid');
          return JSON.parse((await runRemote([op, chatId, ...(op === 'incident-resolved' ? [outcome] : [])])).stdout);
        }
        case 'open': return fields.taskId ? openStep(fields) : open(fields);
        case 'input': live(key).term.write(String(fields.data ?? '')); return true;
        case 'resize': {
          const cols = Math.max(10, Math.min(1000, Number(fields.cols) | 0));
          const rows = Math.max(4, Math.min(500, Number(fields.rows) | 0));
          const entry = sessions.get(key);
          if (entry) { entry.cols = cols; entry.rows = rows; }
          live(key).term.resize(cols, rows);
          return true;
        }
        case 'upload': {
          const bytes = Buffer.from(fields.bytes || []);
          if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw new Error('文件为空或超过 25 MB。');
          return upload({ projectId: fields.projectId, name: fields.name, fileName: String(fields.fileName || 'file'), bytes });
        }
        case 'key': return publicKey();
        case 'close':
        case 'forget': {
          // 结束 / deleting the chat: the CLI on服务器ends too (its conversation stays and is continued next time).
          const entry = sessions.get(key);
          if (entry) { entry.closing = true; clearTimeout(entry.timer); try { entry.term?.kill(); } catch {} }
          sessions.delete(key);
          releaseMount(key);
          const [provider, kind, chatId] = key.split(':');
          // A takeover terminal ends with its connection; there is no chat CLI to stop on VPS2.
          if (kind === 'step') { emit(key, { type: 'state', ...view(key) }); return { stopped: true }; }
          // The connection is gone either way (the CLI ends with it on VPS2); whether VPS2 confirmed it is reported.
          const stopped = await stopRemote(provider, chatId).then(() => true, () => false);
          emit(key, { type: 'state', ...view(key) });
          return { stopped };
        }
        default: throw new Error('invalid_cli_operation');
      }
    },
    // CLI chats that are working (for the update gate). Merely connected ones do not count: a restart ends their CLI on
    // VPS2 and the next connection continues the same conversation, so an idle chat loses nothing. A CLI at work
    // keeps redrawing its screen (spinner, output), so "printed something in the last 30 s" marks it as busy.
    activeCount({ now = Date.now(), quietMs = 30000 } = {}) {
      return [...sessions.values()].filter((entry) => entry.term && !entry.closing && now - (entry.outputAt || 0) < quietMs).length;
    },
    // Quitting AgentDesk disconnects: the CLIs on VPS2 end and continue their conversations next time.
    closeAll() {
      for (const entry of sessions.values()) { entry.closing = true; clearTimeout(entry.timer); try { entry.term?.kill(); } catch {} }
      for (const mount of [...mounts.values()]) stopMount(mount);
      socketClient?.close();
    },
  };
}

module.exports = { createNativeCli, computerSftpServer };
