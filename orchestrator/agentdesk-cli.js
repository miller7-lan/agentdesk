#!/usr/bin/env node
// Native CLI single chats over plain SSH. A device's "cli" key in the agentdesk account's authorized keys forces:
//
//   restrict,pty,command="/usr/bin/env AGENTDESK_DEVICE=<id> AGENTDESK_PLATFORM=<p> /opt/agentdesk-orchestrator/node /opt/agentdesk-orchestrator/agentdesk-cli.js" <key>
//
// and the client runs `ssh -tt agentdesk@vps2 cli <provider> <chatId> <projectId> <nameHex> <write|read>`. This
// program (running as agentdesk, never root) starts the official CLI on the SSH terminal itself: keystrokes and
// screen go straight through sshd, as in the person's own terminal. The CLI works in a folder of this device and
// project on VPS2, in a sandbox of its own (cli-jail.js: no view of VPS2 beyond the programs, no access to its
// services, its own home per device with only the login shared), with this device's own conversation history
// (each chat continues its own conversation; /resume lists the device's conversations). Devices never see each
// other's folders or history. Group chat, its CLIs and their state are not touched.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const jail = require('./cli-jail');
const continuity = require('./cli-handoff');
const { BINS, projectFolderName } = require('./native-tui');

const STATE = '/var/lib/agentdesk-orchestrator';
const PROVIDERS = ['claude', 'codex', 'grok', 'antigravity'];
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CHAT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

function parseRequest(original = '', env = process.env) {
  const device = env.AGENTDESK_DEVICE;
  if (!DEVICE.test(device || '')) throw new Error('cli_device_missing');
  if (typeof original !== 'string' || original.length > 1700 || /[^\x20-\x7e]/.test(original)) throw new Error('cli_request_invalid');
  const words = original.trim().split(/ +/);
  // A 7th word: `vps` (this device's folder on VPS2), `local` (0.5.3-0.5.6: the computer serves the project folder
  // only, `mount <projectId>`) or `pc` (0.5.7+: the computer serves all of itself, `mount computer`), then the
  // project's folder on that computer as hex, where the CLI starts.
  if (![6, 7, 8].includes(words.length) || words[0] !== 'cli') throw new Error('cli_request_invalid');
  const [, provider, chatId, projectId, nameHex, mode, place = 'vps', rootHex] = words;
  if (!['local', 'vps', 'pc'].includes(place) || (place === 'pc') !== (words.length === 8)) throw new Error('cli_place_invalid');
  if (!PROVIDERS.includes(provider)) throw new Error('cli_provider_invalid');
  if (!CHAT.test(chatId) || !CHAT.test(projectId)) throw new Error('cli_chat_invalid');
  if (!/^(?:[a-f0-9]{2}){1,240}$/.test(nameHex)) throw new Error('cli_name_invalid');
  // `full` (0.3.1): like write, and Antigravity approves its own actions (the person chose 「完全自动」 in the app).
  if (!['write', 'read'].includes(mode) && !(mode === 'full' && provider === 'antigravity')) throw new Error('cli_mode_invalid');
  const platform = env.AGENTDESK_PLATFORM === 'darwin' ? 'darwin' : 'win32';
  return { device, platform, provider, chatId, projectId,
    name: projectFolderName(Buffer.from(nameHex, 'hex').toString('utf8')), writable: mode !== 'read', full: mode === 'full', local: place === 'local',
    computer: place === 'pc', start: place === 'pc' ? computerPath(platform, rootHex) : null };
}

// Where a folder of the computer appears in the sandbox: a Mac's paths are its own (/Users/…, /Volumes/…); Windows
// drives are /c, /d, … (as in Git Bash). Anything else, or a path climbing out with .., is refused.
function computerPath(platform, rootHex) {
  if (!/^(?:[a-f0-9]{2}){1,500}$/.test(rootHex || '')) throw new Error('cli_root_invalid');
  const root = Buffer.from(rootHex, 'hex').toString('utf8');
  if (/[\x00-\x1f]/.test(root)) throw new Error('cli_root_invalid');
  let parts;
  if (platform === 'win32') {
    const match = /^([A-Za-z]):[\\/](.*)$/.exec(root);
    if (!match) throw new Error('cli_root_invalid');
    parts = [match[1].toLowerCase(), ...match[2].split(/[\\/]+/)];
  } else {
    if (!/^\/(Users|Volumes)\//.test(root)) throw new Error('cli_root_invalid');
    parts = root.split('/');
  }
  parts = parts.filter(Boolean);
  if (parts.some((part) => part === '..' || part === '.')) throw new Error('cli_root_invalid');
  return '/' + parts.join('/');
}

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
function writeJson(file, value) {
  const temp = file + '.' + process.pid + '.' + randomUUID().slice(0, 8);
  fs.writeFileSync(temp, JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.renameSync(temp, file);
}
const list = (folder) => { try { return fs.readdirSync(folder); } catch { return []; } };

function prompt({ platform, writable, cwd, local, whole }) {
  const computer = platform === 'darwin' ? 'Mac' : 'Windows';
  return [`[AgentDesk 原生 CLI 单聊｜${writable ? '可修改' : '只读规划'}]`,
    whole ? `- 你运行在服务器上，但用户这台 ${computer} 电脑已整台挂载进来，权限和用户本人一样：${platform === 'darwin' ? '路径与用户 Mac 上相同（/Users/…、/Volumes/…）' : 'Windows 各盘在 /c、/d…（C:\\Users\\x 即 /c/Users/x，也显示为 /pc/C:/Users/x，两者相同）'}。当前目录 ${cwd} 就是用户正在用的项目，在这里读写就是直接改用户电脑上的文件。你自己的 shell 命令在 服务器（Linux）上执行，经网络读写这些文件，较慢；要在用户电脑上用本机的程序和环境（如 git、npm、编译、安装软件），用下面的 pc 命令。`
      : local ? `- 你运行在服务器上；工作目录 ${cwd} 就是用户 ${computer} 电脑上这个项目的文件夹（实时挂载），在这里读写文件就是直接改用户电脑上的文件。挂载走网络，大量小文件操作会慢一些。`
      : `- 你运行在服务器上，工作目录 ${cwd} 是这台设备这个项目在服务器上的文件夹（不是用户电脑）。`,
    '- 用户拖进来或粘贴的文件在 /uploads/ 里。',
    `- 需要用户 ${computer} 电脑上的文件、程序或环境时，用 \`pc '<命令>'\` 在用户电脑上执行（${platform === 'darwin' ? 'zsh' : 'PowerShell'} 语法）。命令在 AgentDesk 里这个单聊的共用终端中运行，用户看得到、也可以接管；输出和退出码会返回给你。长时间运行的程序用 \`pc --new '<命令>'\`；需要用户输入密码或确认时用 \`pc --ask '<请用户做什么>'\`，用户交还后会返回终端内容；\`pc --screen\` 查看终端当前内容。`,
    '- 是否批准每个操作由用户在你的界面里决定，按你平常的方式请求批准即可。'].join('\n');
}

// The conversation this chat continues: Claude and Grok take an id we choose; Codex and Antigravity name their own,
// found after the first run (newest one in this chat's folder / this device's history, made after it started).
function sessionArgs(provider, record) {
  if (provider === 'claude' || provider === 'grok') {
    return record.started ? ['--resume', record.session] : ['--session-id', record.session];
  }
  if (provider === 'antigravity') return record.session ? ['--conversation', record.session] : [];
  return [];
}

// Inside the `computer` sandbox /Users -> /pc/Users, /Volumes -> /pc/Volumes (Mac) and /c -> /pc/C: (Windows), so a
// CLI recording realpath(getcwd()) writes `/pc/...` while `launch.cwd` is `/Users/...` or `/c/...`.
function normalizeSandboxCwd(value) {
  if (typeof value !== 'string') return '';
  const win = /^\/pc\/([A-Za-z]):(\/.*|$)/.exec(value);
  if (win) return '/' + win[1].toLowerCase() + (win[2] || '');
  if (/^\/pc\/(Users|Volumes)(\/|$)/.test(value)) return value.slice(3);
  return value;
}

function readFirstLine(file, maxBytes = 2 * 1024 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65536);
    while (total < maxBytes) {
      const read = fs.readSync(fd, buf, 0, Math.min(buf.length, maxBytes - total), total);
      if (read <= 0) break;
      const nl = buf.subarray(0, read).indexOf(10);
      if (nl >= 0) {
        chunks.push(Buffer.from(buf.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(buf.subarray(0, read)));
      total += read;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// taken: conversations other chats already have. Two chats opened before either has a message would otherwise both take
// the first conversation that appears.
function findNewSession(provider, { home, cwd, since, taken = new Set() }) {
  if (provider === 'codex') {
    const targetCwd = normalizeSandboxCwd(cwd);
    const root = path.join(home, '.codex', 'sessions');   // the device's own home
    const desc = (items) => items.filter((item) => /^\d+$/.test(item)).sort().reverse();
    for (const year of desc(list(root)).slice(0, 2)) for (const month of desc(list(path.join(root, year))).slice(0, 2)) {
      for (const day of desc(list(path.join(root, year, month))).slice(0, 3)) {
        const folder = path.join(root, year, month, day);
        for (const file of list(folder).filter((item) => item.endsWith('.jsonl')).sort().reverse()) {
          const full = path.join(folder, file);
          try {
            if (fs.statSync(full).mtimeMs < since) continue;
            const meta = JSON.parse(readFirstLine(full));
            if (normalizeSandboxCwd(meta?.payload?.cwd) === targetCwd && typeof meta.payload.id === 'string' && !taken.has(meta.payload.id)) return meta.payload.id;
          } catch {}
        }
      }
    }
  }
  if (provider === 'antigravity') {
    // agy notes the last conversation of each folder: one noted for another folder is not this chat's.
    const last = readJson(path.join(home, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json'), null) || {};
    const elsewhere = new Set(Object.entries(last).filter(([folder]) => cwd && folder !== cwd).map(([, id]) => id));
    const fresh = antigravityFiles(home).filter((file) => UUID.test(path.basename(file).split('.')[0]))
      .map((file) => ({ id: path.basename(file).split('.')[0], at: (() => { try { return fs.statSync(file).birthtimeMs || fs.statSync(file).mtimeMs; } catch { return 0; } })() }))
      .filter((item) => item.at >= since && !taken.has(item.id) && !elsewhere.has(item.id)).sort((a, b) => b.at - a.at);
    return fresh[0]?.id || null;
  }
  return null;
}

// The conversations this device's other chats with the same CLI already have.
function takenSessions(folder, own) {
  const provider = path.basename(own).split('-')[0];
  return new Set(list(folder).filter((file) => file.startsWith(provider + '-') && file.endsWith('.json') && file !== path.basename(own))
    .map((file) => readJson(path.join(folder, file), null)?.session).filter(Boolean));
}

const INSIDE_HOME = '/home/agentdesk';

// Where each CLI keeps a conversation once it has one (agy: ~/.gemini/antigravity-cli/conversations/<id>.db, created
// with the first message; it also reads ~/.gemini/antigravity/conversations. Codex writes its rollout only after the
// first message). A chat opened and left without a
// message has no conversation, so passing its id would only show "conversation … not found" or fail the start.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANTIGRAVITY_CONVERSATIONS = [['.gemini', 'antigravity-cli', 'conversations'], ['.gemini', 'antigravity', 'conversations']];
const antigravityFiles = (home) => ANTIGRAVITY_CONVERSATIONS.flatMap((parts) => list(path.join(home, ...parts)).map((file) => path.join(home, ...parts, file)));
function sessionExists(provider, home, id) {
  if (typeof id !== 'string' || !UUID.test(id)) return false;
  const inFolders = (root, match) => list(root).some((sub) => list(path.join(root, sub)).some(match));
  if (provider === 'claude') return inFolders(path.join(home, '.claude', 'projects'), (file) => file === id + '.jsonl');
  if (provider === 'grok') return inFolders(path.join(home, '.grok', 'sessions'), (file) => file === id);
  if (provider === 'antigravity') return antigravityFiles(home).some((file) => path.basename(file).split('.')[0] === id);
  if (provider === 'codex') {
    const root = path.join(home, '.codex', 'sessions');
    for (const year of list(root)) for (const month of list(path.join(root, year))) for (const day of list(path.join(root, year, month))) {
      if (list(path.join(root, year, month, day)).some((file) => file.endsWith('-' + id + '.jsonl'))) return true;
    }
  }
  return false;
}

// Drops a remembered conversation the CLI does not have (never got a message, or an id an older version invented),
// so the chat starts cleanly instead of asking the CLI for a conversation that is not there.
function checkRecord(provider, record, home) {
  if (provider === 'claude' || provider === 'grok') {
    if (record.started && !sessionExists(provider, home, record.session)) record.started = false;
    if (!record.session) record.session = randomUUID();
  } else if (record.session && !sessionExists(provider, home, record.session)) record.session = null;
  return record;
}

// Whether the computer's files are mounted there now (waits up to `ms` for a mount that is on its way).
function mountedSoon(directory, ms = 10_000) {
  const decode = (text) => text.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)));
  for (const until = Date.now() + ms; ;) {
    try {
      if (fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some((line) => decode(line.split(' ')[4] || '') === directory)) return true;
    } catch {}
    if (Date.now() >= until) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
}

// 完全自动 skips every permission question of agy; the folder trust question (once per folder) stays.
const antigravityMode = ({ writable, full }) => !writable ? ['--mode', 'plan'] : full ? ['--dangerously-skip-permissions'] : [];

function plan(request, { record, fresh = false, env = process.env, notice = () => {} } = {}) {
  const { device, provider, projectId, name, writable, platform } = request;
  const deviceRoot = path.join(STATE, 'cli-chats', device);
  // The computer's files not there (AgentDesk on it offline, or the mount failed): this device's folder on VPS2.
  // A mount whose connection just dropped is still listed but answers ENOTCONN: that counts as not there.
  const reachable = (folder) => { try { fs.readdirSync(folder); return true; } catch { return false; } };
  if (request.computer && !(mountedSoon(path.join(deviceRoot, 'pc-files')) && reachable(path.join(deviceRoot, 'pc-files')))) {
    notice('没连上你电脑上的文件，这次先在服务器上的文件夹里工作；重新连接后会回到你电脑上的项目。');
    request = { ...request, computer: false, start: null };
  }
  const home = path.join(deviceRoot, 'home', provider);
  if (!fresh && record) checkRecord(provider, record, home);
  const workspace = path.join(deviceRoot, 'work', projectId);
  const runtime = fs.mkdtempSync(path.join('/var/tmp', 'agentdesk-cli-'));
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  // AgentDesk Lite: each device signs in to the CLIs itself (`/login` etc. inside the CLI), kept in its own home.
  // A shared login for all devices only when the administrator asks for it with STATE/shared-login.
  const logins = jail.prepareHome(provider, home, fs.existsSync(path.join(STATE, 'shared-login')) ? path.join(STATE, 'homes') : null);
  const cwd = request.computer ? request.start : `/work/${name}`;
  const text = prompt({ platform, writable, cwd, local: request.local, whole: request.computer });
  const args = [];
  const extra = [];
  if (provider === 'claude') {
    args.push('--append-system-prompt', text, ...(writable ? [] : ['--permission-mode', 'plan']));
  } else if (provider === 'codex') {
    // Codex's own command sandbox (bubblewrap) cannot start inside this one (no nested user namespaces) and every
    // command then fails. With the person's consent (2026-11-28) this sandbox (cli-jail.js) is the boundary instead;
    // a read-only chat gets its folders read-only from it. Whether Codex asks first stays Codex's own (/approvals).
    args.push('-c', `developer_instructions=${JSON.stringify(text)}`, '-c', 'web_search="live"', '--sandbox', 'danger-full-access');
  } else if (provider === 'grok') {
    const leader = fs.mkdtempSync(path.join(runtime, 'grok-leader-'));
    extra.push([leader, leader]);
    args.push('--no-auto-update', '--rules', text, '--leader-socket', path.join(leader, 'grok.sock'),
      ...(writable ? [] : ['--permission-mode', 'plan']));
  } else {
    args.push(...antigravityMode(request));
  }
  if (!fresh) args.push(...sessionArgs(provider, record));
  else if (provider === 'claude' || provider === 'grok') args.push('--session-id', record.session);
  if (provider === 'codex' && !fresh && record.session) args.unshift('resume', record.session);
  const handoff = fs.existsSync(path.join(deviceRoot,'continuity','state.sqlite')) && continuity.target(deviceRoot, request);
  const mounts = [];
  if (handoff) {
    mounts.push([handoff.dir, '/handoff']);
    if (handoff.state === 'preparing') {
      if (handoff.model !== '-') args.push('--model', handoff.model);
      if (handoff.effort !== '-') {
        if (provider === 'codex') args.push('-c', 'model_reasoning_effort=' + JSON.stringify(handoff.effort));
        else args.push('--effort', handoff.effort);
      }
      if (provider === 'antigravity') args.push('--prompt-interactive');
      args.push(fs.readFileSync(path.join(handoff.dir,'HANDOFF.md'),'utf8'));
    }
  }
  // The device's bridge to its computer (`pc`): the folder holding the socket, read-only (connecting needs no more).
  const pcFolder = path.join(deviceRoot, 'pc');
  fs.mkdirSync(pcFolder, { recursive: true, mode: 0o700 });
  // The computer's own project folder (`mount`), when it serves one: mounted at a fixed place, so a sandbox that is
  // already running sees it again after a reconnect.
  let folder = workspace;
  let computer = null;
  if (request.computer) {
    // The whole computer (`mount computer`), at the device's fixed place, shown under its own paths.
    computer = { folder: path.join(deviceRoot, 'pc-files'), platform };
  } else if (request.local) {
    folder = mountFor(request.device, projectId);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  }
  const uploads = path.join(deviceRoot, 'uploads', projectId);
  fs.mkdirSync(uploads, { recursive: true, mode: 0o700 });
  extra.push([uploads, '/uploads']);
  // A Mac project: `git` runs on the Mac itself (cli-git.py), where it is fast; the real git stays for what must run here.
  // Only when this computer's AgentDesk said it runs git (an older one would leave every git call waiting).
  const caps = readJson(path.join(pcFolder, 'caps.json'), {});
  const macGit = Boolean(computer && platform === 'darwin' && caps.git === true && fs.existsSync('/usr/bin/git'));
  const pcGit = macGit ? [['/usr/bin/git', '/run/agentdesk/git-real'], [path.join(__dirname, 'cli-git.py'), '/usr/bin/git']] : [];
  const jailed = jail.jailArgs({ runtime, home, workspace: computer ? null : folder, computer, cwd, writable, logins, extra,
    readOnly: [...mounts, [pcFolder, '/run/agentdesk/pc'], [path.join(__dirname, 'cli-pc.py'), '/usr/local/bin/pc'], ...pcGit] });
  // Nothing of this process's environment goes in but the terminal's type and language.
  const childEnv = { HOME: INSIDE_HOME, USER: 'agentdesk', LOGNAME: 'agentdesk', SHELL: '/bin/bash', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    COLORTERM: env.COLORTERM || 'truecolor', TERM: /^[\w.-]{1,40}$/.test(env.TERM || '') ? env.TERM : 'xterm-256color',
    AGENTDESK_NATIVE_CLI: '1', AGENTDESK_CHAT: `${provider}:${request.chatId}`, TMPDIR: '/tmp', PATH: '/usr/local/bin:/usr/bin:/bin:/opt/agentdesk-node24/bin' };
  if (macGit) childEnv.AGENTDESK_PC_GIT = 'darwin';
  if (provider === 'codex') childEnv.CODEX_HOME = path.posix.join(INSIDE_HOME, '.codex');
  return { command: BINS[provider], args, jail: jailed, env: childEnv, runtime, home, cwd, handoff };
}

// `upload <chat> <projectHex> <nameHex> [size]`: the file on stdin goes to .uploads/ in this device's project folder (no terminal),
// and the path the CLI sees is printed. 25 MB at most.
function upload(original, env = process.env, state = STATE) {
  const device = env.AGENTDESK_DEVICE;
  const words = String(original || '').trim().split(/ +/);
  if (!DEVICE.test(device || '') || ![4, 5].includes(words.length) || words[0] !== 'upload' || !CHAT.test(words[1]) ||
      !/^(?:[a-f0-9]{2}){1,240}$/.test(words[2]) || !/^(?:[a-f0-9]{2}){1,240}$/.test(words[3]) ||
      (words.length === 5 && !/^[1-9][0-9]{0,8}$/.test(words[4]))) {
    process.stderr.write('upload_request_invalid\n'); process.exit(2);
  }
  const project = projectFolderName(Buffer.from(words[2], 'hex').toString('utf8'));
  const base = path.basename(Buffer.from(words[3], 'hex').toString('utf8')).normalize('NFC').replace(/[^\p{L}\p{N}._ -]/gu, '_').trim().slice(-80) || 'file';
  const folder = path.join(state, 'cli-chats', device, 'uploads', words[1]);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  // The name is claimed atomically (O_EXCL): two uploads of the same name at once get different names.
  let target;
  for (let n = 1; ; n++) {
    target = path.join(folder, n === 1 ? base : base.replace(/(\.[^.]*)?$/, `-${n}$1`));
    try { fs.closeSync(fs.openSync(target, 'wx', 0o600)); break; }
    catch (error) { if (error.code !== 'EEXIST' || n > 999) throw error; }
  }
  const out = fs.createWriteStream(target, { flags: 'w', mode: 0o600 });
  // Giving up removes the file only once the stream is closed (an open or write still in flight would otherwise
  // recreate it or throw).
  let aborted = false;
  const abort = (reason, code) => {
    if (aborted) return;
    aborted = true;
    process.stdin.pause();
    out.on('error', () => {});
    out.once('close', () => { fs.rmSync(target, { force: true }); process.stderr.write(reason + '\n'); process.exit(code); });
    out.destroy();
  };
  out.on('error', () => abort('upload_failed', 5));
  let size = 0;
  process.stdin.on('data', (chunk) => {
    if (aborted) return;
    size += chunk.length;
    if (size > 25 * 1024 * 1024) { abort('upload_too_large', 3); return; }
    out.write(chunk);
  });
  // An empty or short file (the sender's stdin lost on the way, seen with Windows' ssh.exe) is removed, not kept.
  const expected = words.length === 5 ? Number(words[4]) : null;
  process.stdin.on('error', () => abort('upload_incomplete', 4));
  process.stdin.on('end', () => {
    if (aborted) return;
    if (size === 0 || (expected !== null && size !== expected)) { abort('upload_incomplete', 4); return; }
    out.end(() => process.stdout.write(`/uploads/${path.basename(target)}\n`));
  });
}

// Each chat's CLI runs only while its connection does (the person's choice, 2026-11-28): a dropped connection ends
// it at once (sshd hangs up within ~30 s, ClientAlive in 60-agentdesk-bridge.conf) and the next connection starts
// the CLI again on the same conversation (--resume / codex resume), which shows it again. Chats started before
// this ran in dtach sessions; the socket path is kept so such a session is found and ended.
const socketFor = (request) => path.join(STATE, 'cli-chats', request.device, 'sessions', `${request.provider}-${request.chatId}.sock`);
const metaFor = (request) => socketFor(request).replace(/\.sock$/, '.json');

// Whether pid is still this chat's CLI (a pid in an old record may since belong to something else).
function ownsChat(pid, request) {
  try {
    if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('agentdesk-cli.js')) return false;
    const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    return environ.includes(`cli ${request.provider} ${request.chatId} `);
  } catch { return false; }
}
const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };

// Ends the chat's previous CLI, if one still runs (an old dtach session, or a connection VPS2 has not noticed yet is
// gone), and waits for it, so its conversation is saved before it is continued.
async function endPrevious(request) {
  const meta = readJson(metaFor(request), null);
  const pid = Number(meta?.pid);
  if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && ownsChat(pid, request)) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
    for (let waited = 0; waited < 8000 && !gone(pid); waited += 200) await new Promise((resolve) => setTimeout(resolve, 200));
    if (!gone(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} await new Promise((resolve) => setTimeout(resolve, 500)); }
  }
  try { fs.unlinkSync(socketFor(request)); } catch {}
}

function stopSession(request) {
  const meta = readJson(metaFor(request), null);
  if (meta?.pid) { try { process.kill(meta.pid, 'SIGTERM'); } catch {} }
  setTimeout(() => { try { if (meta?.pid) process.kill(meta.pid, 'SIGKILL'); } catch {} }, 3000).unref?.();
  try { fs.unlinkSync(metaFor(request)); } catch {}
}

// `stop <provider> <chatId>`: ends that chat's running CLI (结束, switching mode, deleting the chat).
async function stop(original, env) {
  const words = String(original).trim().split(/ +/);
  if (words.length !== 3 || !PROVIDERS.includes(words[1]) || !CHAT.test(words[2]) || !DEVICE.test(env.AGENTDESK_DEVICE || '')) {
    process.stderr.write('stop_request_invalid\n'); process.exit(2);
  }
  stopSession({ device: env.AGENTDESK_DEVICE, provider: words[1], chatId: words[2] });
  process.stdout.write('stopped\n');
}

// `pcbridge`: AgentDesk's own connection (no terminal) serving `pc` for this device's CLIs. It listens on the device's
// bridge socket and passes each request to the computer as one JSON line on stdout; the computer's answers come
// back as JSON lines on stdin ({ id, type: out|note|done, … }). One bridge per device: a new connection replaces the
// old one (the computer reconnecting after a network drop). The socket's place is fixed here, never the client's.
function pcBridge(env = process.env) {
  const device = env.AGENTDESK_DEVICE;
  if (!DEVICE.test(device || '')) { process.stderr.write('pcbridge_device_missing\n'); process.exit(2); }
  const folder = path.join(STATE, 'cli-chats', device, 'pc');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const socket = path.join(folder, 'bridge.sock');
  const pidFile = path.join(folder, 'bridge.pid');
  const capsFile = path.join(folder, 'caps.json');
  try { fs.unlinkSync(capsFile); } catch {}
  const previous = Number(readJson(pidFile, {}).pid);
  // Recorded before the old one is told to end: ending, it removes the socket only while the record is still its own.
  writeJson(pidFile, { pid: process.pid, at: new Date().toISOString() });
  if (previous && previous !== process.pid) { try { process.kill(previous, 'SIGTERM'); } catch {} }
  try { fs.unlinkSync(socket); } catch {}
  const net = require('node:net');
  const waiting = new Map();          // id -> socket of the `pc` waiting for it
  let next = 1;
  const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  const server = net.createServer((conn) => {
    let input = '';
    let id = null;
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      if (id) return;
      input += chunk;
      if (input.length > 80 * 1024) { conn.destroy(); return; }
      const end = input.indexOf('\n');
      if (end < 0) return;
      let request;
      try { request = JSON.parse(input.slice(0, end)); } catch { conn.destroy(); return; }
      const gitRequest = request?.op === 'git' && typeof request.cwd === 'string' && request.cwd.startsWith('/') && request.cwd.length <= 4096 &&
        Array.isArray(request.args) && request.args.length <= 2000 && request.args.every((item) => typeof item === 'string' && item.length <= 65536);
      if ((!['run', 'ask', 'screen'].includes(request?.op) && !gitRequest) || !/^(claude|codex|grok|antigravity):[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(request.chat || '')) {
        conn.end(JSON.stringify({ type: 'done', code: 2, text: 'pc: 请求无效\n' }) + '\n');
        return;
      }
      id = next++;
      if (request.op === 'run') conn.pcRun = { chat:request.chat,command:request.command,at:Date.now() };
      waiting.set(id, conn);
      // git (cli-git.py): run quietly on the computer, the answer is its output and exit code (not the terminal).
      if (gitRequest) { send({ id, op: 'git', chat: request.chat, cwd: request.cwd, args: request.args }); return; }
      send({ id, op: request.op, chat: request.chat, command: typeof request.command === 'string' ? request.command.slice(0, 65536) : undefined,
        message: typeof request.message === 'string' ? request.message.slice(0, 4000) : undefined, newTerminal: request.newTerminal === true,
        timeout: Math.max(1, Math.min(6 * 3600, Number(request.timeout) || 600)) });
    });
    conn.on('close', () => { if (id && waiting.delete(id)) send({ id, op: 'cancel' }); });
    conn.on('error', () => {});
  });
  server.listen(socket, () => {
    fs.chmodSync(socket, 0o600);
    send({ op: 'ready' });
  });
  // The repair service's way to this computer (0.7.0): a second socket in a folder no CLI sandbox gets (only pc/ is
  // bound into them), for hidden repair commands; the computer runs them only if its person allowed automatic repair.
  const repairFolder = path.join(STATE, 'cli-chats', device, 'pc-repair');
  fs.mkdirSync(repairFolder, { recursive: true, mode: 0o700 });
  const repairSocket = path.join(repairFolder, 'repair.sock');
  try { fs.unlinkSync(repairSocket); } catch {}
  const repairServer = net.createServer((conn) => {
    let input = '';
    let id = null;
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      if (id) return;
      input += chunk;
      if (input.length > 16 * 1024) { conn.destroy(); return; }
      const end = input.indexOf('\n');
      if (end < 0) return;
      let request;
      try { request = JSON.parse(input.slice(0, end)); } catch { conn.destroy(); return; }
      if (request?.op !== 'repair' || typeof request.command !== 'string' || !request.command.trim()) {
        conn.end(JSON.stringify({ type: 'done', code: 2, text: 'repair: 请求无效' }) + '\n');
        return;
      }
      id = next++;
      waiting.set(id, conn);
      send({ id, op: 'repair', command: request.command.slice(0, 8000), timeout: 240 });
    });
    conn.on('close', () => { if (id && waiting.delete(id)) send({ id, op: 'cancel' }); });
    conn.on('error', () => {});
  });
  repairServer.listen(repairSocket, () => fs.chmodSync(repairSocket, 0o600));
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 16 * 1024 * 1024) buffer = buffer.slice(-1024 * 1024);
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      // The computer says what it can do (git: cli-git.py may hand git over); kept while this bridge runs.
      if (message?.type === 'caps') { try { writeJson(capsFile, { git: message.git === true, pid: process.pid }); } catch {} continue; }
      const conn = waiting.get(message?.id);
      if (!conn || !['out', 'note', 'done', 'ack', 'result'].includes(message.type)) continue;
      const answer = { type: message.type };
      if (message.type === 'result') {
        Object.assign(answer, { code: Number.isInteger(message.code) ? message.code : 1, tooLarge: message.tooLarge === true,
          stdout: String(message.stdout ?? '').slice(0, 7 * 1024 * 1024), stderr: String(message.stderr ?? '').slice(0, 1024 * 1024) });
        conn.write(JSON.stringify(answer) + '\n');
        waiting.delete(message.id); conn.end();
        continue;
      }
      if (message.type === 'out') answer.data = String(message.data ?? '').slice(0, 1024 * 1024);
      if (message.type === 'note') answer.text = String(message.text ?? '').slice(0, 2000);
      if (message.type === 'done') { answer.code = Number.isInteger(message.code) ? message.code : 1; answer.text = String(message.text ?? '').slice(0, 1024 * 1024); }
      conn.write(JSON.stringify(answer) + '\n');
      if (message.type === 'done') {
        if (conn.pcRun) try { continuity.pcRun(path.dirname(folder),conn.pcRun.chat,conn.pcRun.command,answer.code,conn.pcRun.at); } catch {}
        waiting.delete(message.id); conn.end(); }
    }
  });
  const quit = () => {
    server.close();
    repairServer.close();
    for (const conn of waiting.values()) { try { conn.end(JSON.stringify({ type: 'done', code: 75, text: 'pc: 与用户电脑的连接中断。\n' }) + '\n'); } catch {} }
    if (readJson(pidFile, {}).pid === process.pid) {
      for (const file of [socket, pidFile]) { try { fs.unlinkSync(file); } catch {} }
    }
    // Only this bridge's own record: a newer bridge for the same computer may already have written its own.
    if (readJson(capsFile, {}).pid === process.pid) {
      try { fs.unlinkSync(capsFile); } catch {}
    }
    process.exit(0);
  };
  process.stdin.on('end', quit);
  process.on('SIGTERM', quit);
  process.on('SIGHUP', quit);
  // Keepalive for the computer's side: a quiet connection still shows it is alive.
  setInterval(() => send({ op: 'ping' }), 20_000).unref();
}

const mountFor = (device, projectId) => path.join(STATE, 'cli-chats', device, 'mounts', projectId);

// `mount <projectId> <write|read>`: the computer serves this project's own folder as SFTP on stdin/stdout (only that
// folder: orchestrator/sftp-project-write.js on its side); it is mounted with sshfs at this device's fixed place for
// the project, which the CLI sandboxes bind as /work/<name>. A new connection replaces an older one. When the
// connection ends the mount goes and the sandboxes see an empty folder until the computer connects again.
async function mountCommand(original, env = process.env) {
  const device = env.AGENTDESK_DEVICE;
  const words = String(original).trim().split(/ +/);
  if (!DEVICE.test(device || '') || words.length !== 3 || !(CHAT.test(words[1]) || words[1] === 'computer') || !['write', 'read'].includes(words[2])) {
    process.stderr.write('mount_request_invalid\n'); process.exit(2);
  }
  const { mountProject, isMounted } = require('./project-mount');
  const directory = words[1] === 'computer' ? path.join(STATE, 'cli-chats', device, 'pc-files') : mountFor(device, words[1]);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (await isMounted(directory)) {
    await new Promise((resolve) => spawn('/usr/bin/fusermount3', ['-u', '-z', directory], { stdio: 'ignore' }).on('exit', resolve).on('error', resolve));
  }
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(name, () => stop.abort(new Error('stopped')));
  let mounted;
  try {
    mounted = await mountProject({ stateDir: path.join(STATE, 'cli-chats', device), directory, input: process.stdin, output: process.stdout,
      readOnly: words[2] === 'read', cache: true, signal: stop.signal });
  } catch (error) { process.stderr.write(`mount_failed ${error.message}\n`); process.exit(1); }
  process.stderr.write('AGENTDESK_MOUNTED\n');
  await new Promise((resolve) => mounted.signal.addEventListener('abort', resolve, { once: true }));
  await mounted.close().catch(() => {});
  process.exit(0);
}

// One retry of the original launch, then one fresh launch only for a broken resumed session.
function startupRecovery() {
  let attempts = 0;
  return (resuming, stopping) => {
    if (stopping) return null;
    if (++attempts === 1) return 'retry';
    return attempts === 2 && resuming ? 'fresh' : null;
  };
}

function resetConversation(root, request, record, handoff) {
  record.session = ['claude', 'grok'].includes(request.provider) ? randomUUID() : null;
  record.started = false;
  if (handoff && continuity.target(root, request)?.id === handoff.id) continuity.target(root, request, 'resend');
}

// ---- incidents (0.7.0 repair assistant) ----
// The client reports a single-chat or handoff failure that its own retries did not fix. Only a reason code and fixed
// fields are kept; the error text the client sends is untrusted data (cut to 4 KiB, control characters removed).
// The device is the one this SSH key belongs to, never what the client says. Files land in a spool the root-owned
// collector reads every minute (it keeps them in /var/lib/agentdesk-repairs/index.sqlite).
const INCIDENT_REASONS = new Set(['cli_start_failed', 'cli_mount_failed', 'handoff_unacked', 'handoff_target_failed']);
const SPOOL = path.join(STATE, 'repair-spool');
const REPAIR_STATUS = path.join(STATE, 'repair-status');
function untrustedText(value) {
  const text = String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
  const bytes = Buffer.from(text, 'utf8');
  return bytes.length <= 4096 ? text : bytes.subarray(0, 4096).toString('utf8').replace(/\uFFFD$/, '');
}
function incidentRecord(words, input, env, now = new Date()) {
  const [, reason, chatId, projectId, ...rest] = words;
  const device = env.AGENTDESK_DEVICE;
  if (rest.length || !INCIDENT_REASONS.has(reason) || !DEVICE.test(device || '') || ![chatId, projectId].every((value) => CHAT.test(value || ''))) {
    throw new Error('incident_invalid');
  }
  let fields = {};
  try { fields = JSON.parse(input || '{}') || {}; } catch { fields = {}; }
  const short = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : undefined;
  return {
    reason, device, chatId, projectId, receivedAt: now.toISOString(),
    clientVersion: short(fields.clientVersion, /^\d+\.\d+\.\d+$/),
    os: short(fields.os, /^(darwin|win32|linux)$/),
    at: short(fields.at, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
    exitCode: Number.isInteger(fields.exitCode) && fields.exitCode >= -1 && fields.exitCode <= 255 ? fields.exitCode : undefined,
    untrusted: untrustedText(fields.untrusted),
  };
}
async function incident(original, env = process.env) {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 16384) break; }
  const record = incidentRecord(original.split(' '), input.slice(0, 16384), env);
  fs.mkdirSync(SPOOL, { recursive: true, mode: 0o700 });
  const name = `${Date.now()}-${record.device}-${randomUUID().slice(0, 8)}.json`;
  writeJson(path.join(SPOOL, name), record);
  // A new report starts over: what this chat showed after an earlier repair no longer applies.
  try {
    fs.mkdirSync(path.join(REPAIR_STATUS, record.device), { recursive: true, mode: 0o700 });
    writeJson(statusFileFor(record.device, record.chatId), { state: 'queued', reason: record.reason, at: record.receivedAt });
  } catch {}
  // Old spool files the collector has long read go away here (the collector itself only reads).
  try {
    for (const file of fs.readdirSync(SPOOL)) {
      if (/^\d+-/.test(file) && Number(file.split('-')[0]) < Date.now() - 3 * 86400000) fs.rmSync(path.join(SPOOL, file), { force: true });
    }
  } catch {}
  process.stdout.write(JSON.stringify({ ok: true }) + '\n');
}
// What the client shows while a repair runs (written by the repair service), and how the retry the client made went.
const statusFileFor = (device, chatId) => path.join(REPAIR_STATUS, device, chatId + '.json');
function incidentStatus(original, env = process.env) {
  const [op, chatId, outcome, ...rest] = original.split(' ');
  const device = env.AGENTDESK_DEVICE;
  if (!DEVICE.test(device || '') || !CHAT.test(chatId || '')) throw new Error('incident_invalid');
  const file = statusFileFor(device, chatId);
  if (op === 'incident-resolved') {
    if (rest.length || !['ok', 'failed'].includes(outcome)) throw new Error('incident_invalid');
    const current = readJson(file, null);
    if (current) writeJson(file, { ...current, client: outcome, clientAt: new Date().toISOString() });
    process.stdout.write(JSON.stringify({ ok: true }) + '\n');
    return;
  }
  const current = readJson(file, null);
  // Queued (reported, not started yet) shows as repairing: the desktop keeps the animation and keeps asking.
  const state = current?.state === 'queued' ? 'repairing' : ['repairing', 'retry', 'fixed', 'unfixed'].includes(current?.state) ? current.state : 'none';
  process.stdout.write(JSON.stringify({ state, retry: current?.retry || null, at: current?.at || null }) + '\n');
}

// 派遣单聊「终端」(2026-12-03): `step <task> <step>` opens the official CLI of a group step the person took over, in
// this terminal: the orchestrator checks that the task belongs to this key's device and the step is taken over, and
// says what to run (the step's own CLI, folder, sandbox, login and conversation). Ending the terminal does not hand
// the step back; the person does that in the app.
// The step's working folder trusted in Codex's config.toml while its takeover terminal runs; the returned function
// takes the entry out again (only one this added). Codex itself may rewrite the file meanwhile: best effort.
function trustCodexFolder(home, folder) {
  const file = path.join(home, '.codex', 'config.toml');
  const header = `[projects.${JSON.stringify(folder)}]`;
  const block = `\n${header}\ntrust_level = "trusted"\n`;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  if (text.includes(header)) return () => {};
  try { fs.appendFileSync(file, block, { mode: 0o600 }); } catch { return () => {}; }
  return () => {
    try { const now = fs.readFileSync(file, 'utf8'); if (now.includes(block)) fs.writeFileSync(file, now.replace(block, ''), { mode: 0o600 }); } catch {}
  };
}
const takeoverPidFile = (taskId, stepId) => path.join(STATE, 'takeovers', taskId + '~' + stepId + '.pid');
const TAKEOVER_ERRORS = {
  takeover_starting: '成员还没停下，请稍后重试', step_not_running: '这一步现在没有在运行，不能接管',
  takeover_no_session: '成员的会话还没建立，等几秒再试', task_access_denied: '这不是这台电脑发起的群聊任务',
  takeover_not_supported: '这个成员暂不支持接管', takeover_launch_unknown: '主控重启过，这一步要等它重新跑起来才能接管',
  unknown_task: '找不到这个群聊任务', unknown_step: '找不到这一步',
};
async function stepTakeover(original, env = process.env) {
  const [, taskId, stepId, ...rest] = original.trim().split(/ +/);
  const device = env.AGENTDESK_DEVICE;
  if (rest.length || !DEVICE.test(device || '') || !/^[0-9a-f-]{36}$/.test(taskId || '') || !/^[\w-]{1,64}$/.test(stepId || '')) {
    throw Error('step_request_invalid');
  }
  const ask = () => require('./mcp').request(path.join(STATE, 'admin.sock'),
    { task_id: taskId, kind: 'task.status', body: { operation: 'takeover_launch', stepId, device } }, 15000);
  let launch;
  // The step's CLI run is still ending right after 「接管」: wait for it (at most about 30 s).
  for (let attempt = 0; ; attempt += 1) {
    try { launch = await ask(); break; } catch (error) {
      if (error.message !== 'takeover_starting' || attempt >= 30) throw Error(TAKEOVER_ERRORS[error.message] || error.message);
      if (attempt === 0) process.stdout.write('\x1b[2mAgentDesk：正在等成员停下…\x1b[0m\r\n');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  if (!launch || typeof launch.command !== 'string' || !Array.isArray(launch.args)) throw Error('takeover_launch_invalid');
  const untrust = launch.codexTrust ? trustCodexFolder(launch.env.HOME, launch.codexTrust) : () => {};
  const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: 'inherit' });
  child.on('exit', untrust);
  // The orchestrator ends this terminal's CLI before the step runs on (scheduler.endTakeoverTerminal): two processes
  // in one conversation would split it (2026-12-03: Codex forked a new session without the person's turn).
  const pidFile = takeoverPidFile(taskId, stepId);
  try { fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(pidFile, String(child.pid), { mode: 0o600 }); } catch {}
  child.on('exit', () => { try { if (fs.readFileSync(pidFile, 'utf8') === String(child.pid)) fs.unlinkSync(pidFile); } catch {} });
  for (const name of ['SIGHUP', 'SIGTERM']) process.on(name, () => { try { child.kill(name); } catch {} });
  for (const name of ['SIGINT', 'SIGQUIT', 'SIGTSTP']) process.on(name, () => {});
  await new Promise((resolve) => {
    child.on('error', (error) => { process.stderr.write(`AgentDesk：启动失败（${error.code || error.message}）\r\n`); resolve(); });
    child.on('exit', resolve);
  });
  process.exit(child.exitCode ?? 0);
}

// 「交还给主控」: the taken-over step runs on in the same conversation.
async function stepHandback(original, env = process.env) {
  const [, taskId, stepId, ...rest] = original.trim().split(/ +/);
  const device = env.AGENTDESK_DEVICE;
  if (rest.length || !DEVICE.test(device || '') || !/^[0-9a-f-]{36}$/.test(taskId || '') || !/^[\w-]{1,64}$/.test(stepId || '')) {
    throw Error('step_request_invalid');
  }
  try {
    await require('./mcp').request(path.join(STATE, 'admin.sock'),
      { task_id: taskId, kind: 'task.status', body: { operation: 'takeover_handback', stepId, device } }, 15000);
  } catch (error) { throw Error(TAKEOVER_ERRORS[error.message] || error.message); }
  process.stdout.write(JSON.stringify({ ok: true }) + '\n');
}

async function main() {
  const original = String(process.env.SSH_ORIGINAL_COMMAND || '');
  if (original.startsWith('mount ')) { await mountCommand(original); return; }
  if (original === 'pcbridge') { pcBridge(); return; }
  // New versions of the app itself, when this server keeps a copy (client-release.js).
  if (/^client-update(?:-file)? /.test(original)) { await require('./client-release').serve(original, { root: path.join(STATE, 'lite-updates') }); return; }
  if (original.startsWith('incident ')) { await incident(original); return; }
  if (/^incident-(status|resolved) /.test(original)) { incidentStatus(original); return; }
  if (original.startsWith('upload ')) { upload(original); return; }
  // Group chat in the sandbox: the start snapshot in, the result out (group-transfer.js).
  if (/^group-(put|get|verify) /.test(original)) { await require('./group-transfer').main({ original, device: process.env.AGENTDESK_DEVICE, state: STATE }); return; }
  if (original.startsWith('stop ')) { await stop(original, process.env); return; }
  if (original.startsWith('step ')) { await stepTakeover(original, process.env); return; }
  if (original.startsWith('step-handback ')) { await stepHandback(original, process.env); return; }
  if (/^handoff-(status|resend) /.test(original)) {
    const [op,provider,chatId,projectId,...rest] = original.split(' ');
    const device=process.env.AGENTDESK_DEVICE;
    if (rest.length || !DEVICE.test(device || '') || !PROVIDERS.includes(provider) || ![chatId,projectId].every(v=>v && CHAT.test(v))) throw Error('handoff_invalid');
    const root=path.join(STATE,'cli-chats',device);
    const req={provider,chatId,projectId,device};
    let row=continuity.target(root,req);
    if (!row) throw Error('handoff_missing');
    if (op === 'handoff-status' && row.state === 'launched') {
      const chatRecordFile = path.join(root,'chats',`${provider}-${chatId}.json`);
      const chatRecord = readJson(chatRecordFile, null);
      let session = chatRecord?.session || null;
      if (!session && chatRecord?.cwd) {
        session = findNewSession(provider, { home: path.join(root,'home',provider), cwd: chatRecord.cwd, since: row.created - 5000, taken: takenSessions(path.dirname(chatRecordFile), chatRecordFile) });
        if (session) { try { writeJson(chatRecordFile, { ...chatRecord, session, at: new Date().toISOString() }); } catch {} }
      }
      if (session && continuity.hasReceipt(continuity.transcript(root,provider,session), row.id)) {
        row = continuity.target(root,req,'ack');
      }
    }
    if (op === 'handoff-resend' && row.state === 'launched') {
      await endPrevious(req);
      row = continuity.target(root,req,'resend');
    }
    process.stdout.write(JSON.stringify({state:row.state,tokens:row.tokens,seconds:row.acked ? (row.acked-row.created)/1000 : null})+'\n');
    return;
  }
  if (original.startsWith('handoff ')) {
    const device = process.env.AGENTDESK_DEVICE;
    if (!DEVICE.test(device || '')) throw Error('cli_device_missing');
    const req = continuity.fields(original.trim().split(/ +/));
    const root = path.join(STATE, 'cli-chats', device);
    const sourceFile = path.join(root,'chats',req.from + '-' + req.source + '.json');
    const prior = readJson(sourceFile, null);
    if (prior?.projectId !== req.project) throw Error('请先在当前项目重新连接一次原单聊，再转交');
    await endPrevious({ device, provider:req.from, chatId:req.source });
    let changes = '';
    for await (const chunk of process.stdin) {
      changes += chunk.toString();
      if (changes.length > 32768) throw Error('handoff_input_large');
    }
    const h = continuity.prepare(root, req, readJson(sourceFile,null), changes);
    process.stdout.write(JSON.stringify({id:h.id,chatId:h.dest.split(':')[1]}) + '\n');
    return;
  }
  let request;
  try { request = parseRequest(original, process.env); }
  catch (error) { process.stderr.write(`AgentDesk：原生 CLI 请求无效（${error.message}）\r\n`); process.exit(2); }
  fs.mkdirSync(path.dirname(socketFor(request)), { recursive: true, mode: 0o700 });
  await endPrevious(request);
  // The connection may be gone while the CLI ends; writing to it then must not stop the conversation being saved.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  try { writeJson(metaFor(request), { pid: process.pid, mode: request.full ? 'full' : request.writable ? 'write' : 'read', at: new Date().toISOString() }); } catch {}
  // One record per chat, so chats of the same device ending at the same moment never overwrite each other.
  const recordFile = path.join(STATE, 'cli-chats', request.device, 'chats', `${request.provider}-${request.chatId}.json`);
  fs.mkdirSync(path.dirname(recordFile), { recursive: true, mode: 0o700 });
  // Claude and Grok take an id we choose; Codex and Antigravity name their own (found after the first message).
  const record = readJson(recordFile, null)
    || { session: (request.provider === 'claude' || request.provider === 'grok') ? randomUUID() : null, started: false };
  if (record.projectId && record.projectId !== request.projectId) throw Error('cli_project_mismatch');
  record.projectId = request.projectId;
  const save = () => { try { writeJson(recordFile, { ...record, at: new Date().toISOString() }); } catch {} };
  save();
  let child;
  let stopping = false;
  let remember = null;
  const nextAttempt = startupRecovery();
  const run = (fresh = false) => {
    const started = Date.now();
    clearInterval(remember);
    // Saved while the CLI runs, not only when it ends: a CLI that is killed still has its conversation continued.
    let checks = 0;
    remember = setInterval(() => {
      if (Date.now() - started < 10_000) return;
      if (request.provider === 'claude' || request.provider === 'grok') {
        if (!record.started) { record.started = true; save(); }
        clearInterval(remember);
      } else if (!record.session) {
        record.session = findNewSession(request.provider, { home: launch.home, cwd: launch.cwd, since: started - 1000, taken: takenSessions(path.dirname(recordFile), recordFile) });
        if (record.session) { save(); clearInterval(remember); } else if (++checks > 60) clearInterval(remember);
      } else clearInterval(remember);
    }, 5000);
    remember.unref?.();
    const launch = plan(request, { record, fresh,
      notice: (text) => process.stdout.write(`\x1b[2mAgentDesk：${text}\x1b[0m\r\n`) });
    if (record.cwd !== launch.cwd) { record.cwd = launch.cwd; save(); }
    // After plan: it drops a remembered conversation the CLI does not have.
    const resuming = !fresh && (['claude', 'grok'].includes(request.provider) ? record.started : Boolean(record.session));
    const retryStart = () => {
      const action = nextAttempt(resuming, stopping);
      if (!action) return false;
      clearInterval(remember);
      const session = record.session && sessionExists(request.provider, launch.home, record.session)
        ? record.session : findNewSession(request.provider, { home: launch.home, cwd: launch.cwd, since: started, taken: takenSessions(path.dirname(recordFile), recordFile) });
      if (session) {
        record.session = session;
        record.started = true;
        save();
      } else if (launch.handoff?.state === 'preparing') {
        // The target exited before creating a conversation; give its retry the same handoff.
        const root = path.join(STATE, 'cli-chats', request.device);
        if (continuity.target(root, request)?.id === launch.handoff.id) continuity.target(root, request, 'resend');
      }
      fs.rmSync(launch.runtime, { recursive: true, force: true });
      if (action === 'fresh') {
        process.stderr.write('AgentDesk：上次的对话无法继续，正在开始新对话…\r\n');
        setTimeout(() => {
          if (stopping) process.exit(1);
          resetConversation(path.join(STATE, 'cli-chats', request.device), request, record, launch.handoff);
          save();
          run(true);
        }, 1000);
        return true;
      }
      process.stderr.write('AgentDesk：启动遇到问题，正在重连原对话…\r\n');
      setTimeout(() => { if (stopping) process.exit(1); else run(); }, 1000);
      return true;
    };
    child = jail.launch(launch.command, launch.args, { jail: launch.jail, env: launch.env,
      onNote: (note) => process.stderr.write(`\x1b[2mAgentDesk：沙盒网络未就绪（${note}）\x1b[0m\r\n`) });
    if (launch.handoff) {
      const root = path.join(STATE,'cli-chats',request.device);
      // A failed spawn never delivered the handoff. Leave it prepared for the retry.
      child.once('spawn', () => continuity.target(root,request,'launch'));
      if (launch.handoff.state !== 'acked') {
        let attempts = 0;
        const timer = setInterval(() => {
          const session = record.session || findNewSession(request.provider, { home: launch.home, cwd: launch.cwd, since: started - 1000, taken: takenSessions(path.dirname(recordFile), recordFile) });
          if (!record.session && session) { record.session = session; save(); }
          const raw = continuity.transcript(root,request.provider,session);
          if (continuity.hasReceipt(raw, launch.handoff.id)) {
            continuity.target(root,request,'ack'); clearInterval(timer);
          } else if (++attempts >= 45) {
            clearInterval(timer);
          }
        },4000);
        timer.unref();
        child.once('close',()=>clearInterval(timer));
      }
    }
    child.on('error', (error) => { if (['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE'].includes(error.code) && retryStart()) return; process.stderr.write(`AgentDesk：启动失败（${error.code || error.message}）\r\n`); process.exit(70); });
    child.on('exit', (code, signal) => {
      clearInterval(remember);
      const quick = Date.now() - started < 10_000;
      if (quick && code && retryStart()) return;
      // Remember the conversation so the chat continues it next time.
      if (request.provider === 'claude' || request.provider === 'grok') {
        record.started = record.started || !quick || code === 0;
      } else if (!record.session) {
        record.session = findNewSession(request.provider, { home: launch.home, cwd: launch.cwd, since: started - 1000, taken: takenSessions(path.dirname(recordFile), recordFile) });
      }
      save();
      fs.rmSync(launch.runtime, { recursive: true, force: true });
      try { if (readJson(metaFor(request), {}).pid === process.pid) fs.unlinkSync(metaFor(request)); } catch {}
      process.exit(signal ? 128 + 1 : code ?? 1);
    });
  };
  run();
  for (const name of ['SIGHUP', 'SIGTERM']) process.on(name, () => { stopping = true; try { child.kill(name); } catch {} });
  for (const name of ['SIGINT', 'SIGQUIT', 'SIGTSTP']) process.on(name, () => {});
}

if (require.main === module) main().catch((error) => { process.stderr.write(`AgentDesk：${error.message}\r\n`); process.exit(1); });

module.exports = { antigravityMode, trustCodexFolder, incidentRecord, untrustedText, startupRecovery, takenSessions, resetConversation, computerPath, parseRequest, plan, sessionArgs, findNewSession, normalizeSandboxCwd, sessionExists, checkRecord, socketFor, upload };
