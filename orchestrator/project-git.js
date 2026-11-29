// Project readiness for group chat: is Git on this computer, is the project folder a Git repository with a
// commit, and — only after the person clicked a button for it — turning the folder into one or installing Git.
// Shared by the Windows and Mac Bridges (windows.js).
const fs = require('node:fs/promises');
const path = require('node:path');
const { execute } = require('./command-runs');

const INIT_MAX_FILES = 5000;
const INIT_MAX_BYTES = 200 * 1024 * 1024;
const WALK_SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.cache', 'dist', 'build', '.gradle', 'target']);
const DEFAULT_GITIGNORE = [
  '# AgentDesk 初始化项目时写入；可以按需修改',
  'node_modules/', '.venv/', 'venv/', '__pycache__/', 'dist/', 'build/', '.next/', '.cache/', 'target/',
  '.env', '.env.*', '*.pem', '*.key', '*.pfx', '*.p12',
  '.DS_Store', 'Thumbs.db', '*.log', '',
].join('\n');

function gitCandidates(config, platform = process.platform, env = process.env) {
  const list = [];
  if (typeof config.git === 'string' && config.git) list.push(config.git);
  list.push('git');
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]) {
      if (base) list.push(path.join(base, 'Git', 'cmd', 'git.exe'));
    }
    if (env.USERPROFILE) list.push(path.join(env.USERPROFILE, 'scoop', 'shims', 'git.exe'));
  } else {
    list.push('/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git');
  }
  return [...new Set(list)];
}

// The first candidate that answers `git --version`. On a Mac without the command line tools /usr/bin/git is a
// stub that exits non-zero, so it does not count.
async function findGit(config, signal, run = execute) {
  for (const binary of gitCandidates(config)) {
    try {
      const result = await run(process.cwd(), binary, ['--version'], 15000, signal, process.env, 2000);
      if (result.code === 0 && /git version/i.test(result.stdout)) return { binary, version: result.stdout.trim().replace(/^git version\s*/i, '') };
    } catch {}
  }
  return null;
}

// Counts files the way an initial commit would take them (skipping dependency and build folders), stopping
// just past the limits.
async function measure(root, limits = { files: INIT_MAX_FILES, bytes: INIT_MAX_BYTES }) {
  let files = 0;
  let bytes = 0;
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files > limits.files || bytes > limits.bytes) return;
      if (entry.isSymbolicLink() || WALK_SKIP.has(entry.name.toLowerCase())) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        files++;
        try { bytes += (await fs.stat(full)).size; } catch {}
      }
    }
  }
  await walk(root);
  return { files, bytes, tooLarge: files > limits.files || bytes > limits.bytes };
}

const same = (a, b) => {
  const fold = (value) => path.resolve(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? fold(a).toLowerCase() === fold(b).toLowerCase() : fold(a) === fold(b);
};

// What the project folder looks like to Git. Never changes anything.
async function projectCheck({ git, found }, root, signal) {
  if (!found) return { git: null, repo: false, hasCommit: false, insideOtherRepo: false };
  const top = await git(root, ['rev-parse', '--show-toplevel'], signal);
  if (top.code !== 0) {
    const size = await measure(root);
    return { git: found.version, repo: false, hasCommit: false, insideOtherRepo: false, files: size.files, bytes: size.bytes, tooLarge: size.tooLarge };
  }
  const topLevel = top.stdout.trim();
  const real = await fs.realpath(topLevel).catch(() => topLevel);
  const insideOtherRepo = !same(real, root);
  const head = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal);
  return { git: found.version, repo: !insideOtherRepo, hasCommit: head.code === 0, insideOtherRepo };
}

// Turns the folder into a Git repository with one commit of what is there now. Only on the person's click;
// refuses huge folders and folders that already belong to another repository; keeps any existing commits.
async function initProject({ git, found }, root, signal) {
  if (!found) throw new Error('git_missing');
  const state = await projectCheck({ git, found }, root, signal);
  if (state.insideOtherRepo) throw new Error('project_inside_other_repo');
  if (state.repo && state.hasCommit) return { initialized: false, head: (await git(root, ['rev-parse', 'HEAD'], signal)).stdout.trim() };
  if (!state.repo) {
    const size = await measure(root);
    if (size.tooLarge) throw new Error('project_init_too_large');
    if ((await git(root, ['init', '--quiet'], signal)).code !== 0) throw new Error('project_init_failed');
  }
  const ignore = path.join(root, '.gitignore');
  let wroteIgnore = false;
  try {
    await fs.writeFile(ignore, DEFAULT_GITIGNORE, { flag: 'wx' });
    wroteIgnore = true;
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if ((await git(root, ['add', '-A', '--', '.'], signal)).code !== 0) throw new Error('project_init_failed');
  const commit = await git(root, ['-c', 'user.name=AgentDesk', '-c', 'user.email=agentdesk@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'AgentDesk 初始快照'], signal);
  if (commit.code !== 0) throw new Error('project_init_failed');
  const head = (await git(root, ['rev-parse', 'HEAD'], signal)).stdout.trim();
  return { initialized: true, head, wroteIgnore };
}

// Installs Git with the system's own installer. Windows: winget (silent). Mac: the command line tools dialog.
async function installGit(signal, run = execute, platform = process.platform) {
  if (platform === 'win32') {
    let result;
    try {
      result = await run(process.cwd(), 'winget', ['install', '--id', 'Git.Git', '-e', '--silent', '--accept-source-agreements',
        '--accept-package-agreements', '--disable-interactivity'], 600000, signal, process.env, 8000);
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('git_install_unavailable');
      throw error;
    }
    // winget exits non-zero when Git is already installed; the caller checks for git afterwards either way.
    return { started: false, code: result.code, output: (result.stdout + result.stderr).slice(-1500) };
  }
  if (platform === 'darwin') {
    try { await run(process.cwd(), 'xcode-select', ['--install'], 30000, signal, process.env, 2000); } catch {}
    return { started: true };
  }
  throw new Error('git_install_unavailable');
}

module.exports = { gitCandidates, findGit, projectCheck, initProject, installGit, measure, DEFAULT_GITIGNORE, INIT_MAX_FILES, INIT_MAX_BYTES };
