// Group chat in the sandbox (docs/GROUP-SSH-BRANCHES.md §3.1, §3.4): the app's own SSH connection (the device's CLI
// key, agentdesk-cli.js) carries the project to VPS2 and the result back. The Bridge takes no part.
//
//   group-put <workspace> <taskId> <size>   stdin: the start snapshot as a Git bundle. It is checked and fetched into
//                                           the workspace's repository as refs/agentdesk/start/<taskId>; prints the commit.
//                                           Exit 4 + "bundle_prerequisite_missing": the repository lacks the commits the
//                                           bundle builds on (the sandbox was cleaned up) — the app sends a full one.
//   group-get <workspace> <taskId>          stdout: the task's result bundle (agentdesk/<taskId>), made by the scheduler.
//
// A device reaches only its own workspaces (config workspaces.<ws>.sshBridge === device).
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEVICE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const MAX_BUNDLE = 2 * 1024 * 1024 * 1024;
const CONFIG = '/etc/agentdesk-orchestrator/config.json';

const spoolFor = (state, workspace) => path.join(state, 'group-bundles', workspace);
const resultFile = (state, workspace, taskId) => path.join(spoolFor(state, workspace), taskId + '.result.bundle');

function parse(original, device, readConfig) {
  const words = String(original || '').trim().split(/ +/);
  const op = words[0];
  if (!DEVICE.test(device || '') || !['group-put', 'group-get'].includes(op)) throw new Error('group_request_invalid');
  if (words.length !== (op === 'group-put' ? 4 : 3) || !NAME.test(words[1]) || !NAME.test(words[2])) throw new Error('group_request_invalid');
  if (op === 'group-put' && !/^[1-9][0-9]{0,10}$/.test(words[3])) throw new Error('group_request_invalid');
  const config = readConfig();
  const workspace = config?.workspaces?.[words[1]];
  if (!workspace || workspace.sshBridge !== device || typeof workspace.repository !== 'string') throw new Error('group_workspace_not_allowed');
  return { op, workspace: words[1], taskId: words[2], size: op === 'group-put' ? Number(words[3]) : 0, repository: workspace.repository };
}

const gitIn = (repo, args) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).toString().trim();

// Checks and fetches a received bundle into the repository; returns the start commit.
function importBundle(repository, taskId, file) {
  if (!fs.existsSync(path.join(repository, 'HEAD'))) {
    fs.mkdirSync(repository, { recursive: true, mode: 0o700 });
    gitIn(repository, ['init', '--bare', '--quiet']);
  }
  try { gitIn(repository, ['bundle', 'verify', file]); }
  catch (error) {
    if (/prerequisite|lacks/i.test(String(error.stderr || error.message))) { const e = new Error('bundle_prerequisite_missing'); e.exit = 4; throw e; }
    const e = new Error('bundle_invalid'); e.exit = 5; throw e;
  }
  const ref = 'refs/agentdesk/start/' + taskId;
  gitIn(repository, ['fetch', '--quiet', '--no-tags', '--force', file, `${ref}:${ref}`]);
  return gitIn(repository, ['rev-parse', ref + '^{commit}']);
}

function main({ original, device, state, input = process.stdin, output = process.stdout, readConfig = () => JSON.parse(fs.readFileSync(CONFIG, 'utf8')), exit = process.exit, stderr = process.stderr }) {
  let request;
  try { request = parse(original, device, readConfig); }
  catch (error) { stderr.write(error.message + '\n'); exit(2); return Promise.resolve(); }
  const spool = spoolFor(state, request.workspace);
  fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
  if (request.op === 'group-get') {
    const file = resultFile(state, request.workspace, request.taskId);
    if (!fs.existsSync(file)) { stderr.write('group_result_missing\n'); exit(3); return Promise.resolve(); }
    return new Promise((resolve) => {
      fs.createReadStream(file).on('error', () => { stderr.write('group_result_failed\n'); exit(5); resolve(); })
        .on('end', resolve).pipe(output);
    });
  }
  const temp = path.join(spool, `.${request.taskId}.${process.pid}.start.bundle`);
  return new Promise((resolve) => {
    const out = fs.createWriteStream(temp, { mode: 0o600 });
    let size = 0;
    let failed = false;
    const fail = (reason, code) => {
      if (failed) return;
      failed = true;
      input.pause?.();
      out.destroy();
      fs.rmSync(temp, { force: true });
      stderr.write(reason + '\n');
      exit(code);
      resolve();
    };
    out.on('error', () => fail('group_put_failed', 5));
    input.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > Math.min(request.size, MAX_BUNDLE)) { fail('group_bundle_too_large', 3); return; }
      out.write(chunk);
    });
    input.on('error', () => fail('group_put_failed', 5));
    input.on('end', () => {
      if (failed) return;
      out.end(() => {
        if (size !== request.size) { fail('group_put_incomplete', 5); return; }
        try {
          const commit = importBundle(request.repository, request.taskId, temp);
          fs.rmSync(temp, { force: true });
          output.write(commit + '\n');
          resolve();
        } catch (error) { fail(error.message, error.exit || 5); }
      });
    });
  });
}

module.exports = { main, parse, importBundle, resultFile, spoolFor };
