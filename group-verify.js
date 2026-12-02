// Group chat verification on the person's own computer (docs/GROUP-SSH-BRANCHES.md §3.4 step 5, §5): a small
// self-hosted CI runner inside the app. It runs only the verification command the person wrote in the project settings,
// on a separate copy of the task's result, never in the project folder.
//
//   prepareCopy   ~/AgentDesk 验证/<project>/副本: a Git clone that shares the project's objects (nothing is copied, the
//                 project folder and its branches are not touched), checked out at the result commit with escaping
//                 symbolic links removed (group-git inspectResult). Dependency folders stay between runs, so the next
//                 run is faster; everything else is cleaned before and after.
//   runVerify     the command in a login shell, with tokens taken out of the environment. On a Mac the system sandbox
//                 (sandbox-exec) hides the key and credential locations of §4; Windows cannot do the same by folder, so
//                 there only the environment is cleaned (the window says so). Timeout, cancel, live output.
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, inspectResult } = require('./group-git');

const TASK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
// Dependency and tool caches kept in the copy between runs (§5: 依赖缓存保留).
const KEEP = ['node_modules', '.venv', 'venv', '.gradle', 'Pods', '.build', 'target', '.cargo', '.pnpm-store', '.yarn/cache'];
const OUTPUT_LIMIT = 64 * 1024;
const DEFAULT_TIMEOUT = 30 * 60_000;

// Environment variables that carry credentials: not handed to code the AI wrote.
const SECRET_ENV = /(TOKEN|SECRET|PASSW|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|COOKIE|SESSION|AUTH)/i;
const DROP_ENV = new Set(['SSH_AUTH_SOCK', 'GPG_AGENT_INFO', 'GIT_ASKPASS', 'SSH_ASKPASS', 'NODE_OPTIONS']);
function cleanEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV.test(key) || DROP_ENV.has(key) || /^(?:AGENTDESK|ELECTRON)_/i.test(key)) continue;
    clean[key] = value;
  }
  return { ...clean, CI: '1', AGENTDESK_VERIFY: '1' };
}

// §4: what the sandbox must not read. Folders, then single files, relative to the home folder.
const HIDDEN_DIRS = ['.ssh', '.gnupg', '.aws', '.azure', '.config/gcloud', '.config/gh', '.kube', '.agentdesk', 'Library/Keychains',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox', 'Library/Application Support/Microsoft Edge',
  'Library/Application Support/BraveSoftware', 'Library/Application Support/Arc', 'Library/Safari', 'Library/Cookies'];
const HIDDEN_FILES = ['.docker/config.json', '.npmrc', '.pypirc', '.netrc', '.git-credentials'];
const sbplString = (value) => '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
function macProfile(home, extraDirs = []) {
  const dirs = [...HIDDEN_DIRS.map((dir) => path.posix.join(home, dir)), ...extraDirs];
  const files = HIDDEN_FILES.map((file) => path.posix.join(home, file));
  return '(version 1)\n(allow default)\n(deny file-read* file-write*\n' +
    dirs.map((dir) => `  (subpath ${sbplString(dir)})`).join('\n') + '\n' +
    files.map((file) => `  (literal ${sbplString(file)})`).join('\n') + ')\n';
}

const safeName = (name) => String(name || 'project').replace(/[\\/:*?"<>|\0-\x1f]/g, '_').replace(/^\.+/, '').trim().slice(0, 60) || 'project';
const copyDir = (home, projectName, root) => {
  const id = require('node:crypto').createHash('sha256').update(root).digest('hex').slice(0, 24);
  return path.join(home, 'AgentDesk 验证', safeName(projectName) + '-' + id, '副本');
};

async function cleanCopy(copy) {
  await git(copy, ['clean', '-ffdxq', ...KEEP.flatMap((dir) => ['-e', dir])], { allowFail: true });
}

// The result of the task (from the bundle the app fetched) as a separate working copy; returns where to run.
async function prepareCopy({ root, taskId, bundle, home = os.homedir(), projectName, workdir }) {
  if (!TASK.test(taskId || '')) throw new Error('invalid_task');
  const top = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
  const start = (await git(top, ['rev-parse', '-q', '--verify', `refs/agentdesk/start/${taskId}^{commit}`], { allowFail: true })).stdout.trim();
  if (!start) throw new Error('start_snapshot_missing');
  await git(top, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--force', bundle, `refs/heads/agentdesk/result/${taskId}:refs/agentdesk/result/${taskId}`]);
  const result = (await git(top, ['rev-parse', `refs/agentdesk/result/${taskId}^{commit}`])).trim();
  const checked = await inspectResult(top, start, result);
  const copy = copyDir(home, projectName, await fs.promises.realpath(top));
  if (!fs.existsSync(path.join(copy, '.git'))) {
    fs.rmSync(copy, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    // --shared: the copy reads the project's objects in place; no hooks come along with a clone.
    await git(path.dirname(copy), ['clone', '-q', '--no-checkout', '--shared', top, copy]);
  } else {
    // The project may have been moved since the last run: point the copy at it again.
    fs.writeFileSync(path.join(copy, '.git', 'objects', 'info', 'alternates'), path.join(path.resolve(top, (await git(top, ['rev-parse', '--git-common-dir'])).trim()), 'objects') + '\n');
  }
  await cleanCopy(copy);
  await git(copy, ['-c', 'core.hooksPath=' + path.join(copy, '.git', 'agentdesk-no-hooks'), '-c', 'advice.detachedHead=false',
    'checkout', '-q', '--force', '--detach', checked.clean]);
  const cwd = workdir ? path.join(copy, workdir) : copy;
  if (!path.resolve(cwd).startsWith(path.resolve(copy))) throw new Error('invalid_workdir');
  return { copy, cwd, commit: result, checked: checked.clean };
}

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } }
}

// Runs the command; resolves { code, output, durationMs, error? }. Never rejects for a failing command.
function runVerify({ command, cwd, platform = process.platform, home = os.homedir(), hiddenDirs = [], env = process.env,
  timeoutMs = DEFAULT_TIMEOUT, signal, onOutput = () => {} }) {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = '';
    let error;
    let child;
    const spawnEnv = cleanEnv(env);
    try {
      if (platform === 'darwin') {
        child = spawn('/usr/bin/sandbox-exec', ['-p', macProfile(home, hiddenDirs), '/bin/zsh', '-lc', command],
          { cwd, env: spawnEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } else if (platform === 'win32') {
        child = spawn(command, { cwd, env: spawnEnv, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } else {
        child = spawn('/bin/bash', ['-lc', command], { cwd, env: spawnEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      }
    } catch (failure) {
      resolve({ code: null, output: '', durationMs: 0, error: 'spawn_failed: ' + failure.message });
      return;
    }
    const take = (chunk) => {
      const text = chunk.toString('utf8');
      output = (output + text).slice(-OUTPUT_LIMIT);
      onOutput(text);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = setTimeout(() => { error = 'timeout'; killTree(child); }, timeoutMs);
    const abort = () => { error ||= 'cancelled'; killTree(child); };
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    child.on('error', (failure) => { error ||= 'spawn_failed: ' + failure.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ code: error ? null : code, output, durationMs: Date.now() - started, ...(error && { error }) });
    });
  });
}

module.exports = { cleanEnv, macProfile, prepareCopy, runVerify, cleanCopy, copyDir, safeName, KEEP };
