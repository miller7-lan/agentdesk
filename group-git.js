// Group chat in the sandbox (docs/GROUP-SSH-BRANCHES.md §3.1, §3.4 step 6, §3.5): what AgentDesk does in the person's
// own Git repository. Nothing here runs AI code; every step is plain Git, done by AgentDesk.
//
//   startSnapshot  when a task is sent: the project as it is (committed + uncommitted, by .gitignore, without big or
//                  secret-looking new files) as a commit under refs/agentdesk/start/<task>. The branch, the index and
//                  the working folder are not touched; no hooks, no signing.
//   bundleStart    that snapshot as a Git bundle for the sandbox, only what the sandbox does not have yet.
//   mergeBack      the AI's result (start → result) as ONE commit on the branch the task started on. Before it, the
//                  save point: uncommitted work is committed on that branch ("AgentDesk 保存点"), tagged
//                  agentdesk/save/<task>. A three-way merge keeps what the person changed meanwhile; a conflict
//                  changes nothing. On another branch now: the commit is added to the task's branch without checkout.
//   undoMerge      back to the save point when nothing came after; otherwise one revert commit. What the folder holds
//                  at that moment is kept first under refs/agentdesk/before-undo/<task>.
//   pruneOld       (§3.5) a task's marks 30 days after its start snapshot: start/result/merged/pre/index/before-undo
//                  refs and the save tag. Commits already on a branch stay; refs/agentdesk/synced/* is kept.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TASK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_NEW_FILE = 10 * 1024 * 1024;
// New files that look like keys or credentials never leave the computer (a forgotten .gitignore entry would leak them).
const SECRET = /(^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)[^/]*|[^/]*\.(?:pem|key|p12|pfx|keystore|jks)|credentials[^/]*|secrets?[^/]*|\.env(?:\.[^/]*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials)$/i;
const IDENTITY = { GIT_AUTHOR_NAME: 'AgentDesk', GIT_AUTHOR_EMAIL: 'agentdesk@localhost', GIT_COMMITTER_NAME: 'AgentDesk', GIT_COMMITTER_EMAIL: 'agentdesk@localhost' };

function git(cwd, args, { env = {}, input, allowFail = false, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', ...args], {
      cwd, maxBuffer, windowsHide: true, encoding: 'buffer',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...env },
    }, (error, stdout, stderr) => {
      const out = stdout.toString('utf8');
      if (error && !allowFail) {
        const wrapped = new Error('git_failed: ' + args[0] + ': ' + (stderr.toString('utf8').trim().split('\n').pop() || error.message));
        wrapped.code = error.code; wrapped.stdout = out; wrapped.stderr = stderr.toString('utf8');
        reject(wrapped);
        return;
      }
      resolve(allowFail ? { code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: out, stderr: stderr.toString('utf8') } : out);
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin?.end();
  });
}

const checkTask = (taskId) => { if (!TASK.test(taskId || '')) throw new Error('invalid_task_id'); };
async function revParse(cwd, ref) {
  const { code, stdout } = await git(cwd, ['rev-parse', '-q', '--verify', ref + '^{commit}'], { allowFail: true });
  return code === 0 ? stdout.trim() : null;
}
async function topLevel(root) { return (await git(root, ['rev-parse', '--show-toplevel'])).trim(); }
async function gitDir(top) { return path.resolve(top, (await git(top, ['rev-parse', '--git-dir'])).trim()); }

// A merge, rebase, cherry-pick or revert in progress: nothing that writes may start.
async function busyState(top) {
  const dir = await gitDir(top);
  for (const name of ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if (fs.existsSync(path.join(dir, name))) return name === 'MERGE_HEAD' ? 'merge' : name.startsWith('rebase') ? 'rebase' : name === 'REVERT_HEAD' ? 'revert' : 'cherry-pick';
  }
  return null;
}
async function currentBranch(top) {
  const { code, stdout } = await git(top, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true });
  return code === 0 ? stdout.trim() : null;
}

// The folder as a tree, in a private index: tracked files as they are now (changes and deletions), new files by
// .gitignore minus big and secret-looking ones. Returns { tree, skipped }.
async function folderTree(top, parent) {
  const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-index-')), 'index');
  const env = { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: '1' };
  try {
    if (parent) await git(top, ['read-tree', parent], { env }); else await git(top, ['read-tree', '--empty'], { env });
    await git(top, ['add', '-u', '--', '.'], { env });
    const others = (await git(top, ['ls-files', '-z', '--others', '--exclude-standard'], { env })).split('\0').filter(Boolean);
    const take = [];
    const skipped = [];
    for (const file of others) {
      if (file.endsWith('/')) { skipped.push({ path: file, reason: 'nested_repository' }); continue; }
      if (SECRET.test(file)) { skipped.push({ path: file, reason: 'secret' }); continue; }
      let size = 0;
      try { size = fs.lstatSync(path.join(top, file)).size; } catch { continue; }
      if (size > MAX_NEW_FILE) { skipped.push({ path: file, reason: 'too_large', size }); continue; }
      take.push(file);
    }
    if (take.length) await git(top, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: take.join('\0') + '\0' });
    const tree = (await git(top, ['write-tree'], { env })).trim();
    return { tree, skipped };
  } finally {
    fs.rmSync(path.dirname(index), { recursive: true, force: true });
  }
}

async function commitTree(top, tree, parents, message, { identity = IDENTITY } = {}) {
  const args = ['commit-tree', '--no-gpg-sign', tree];
  for (const parent of parents) args.push('-p', parent);
  return (await git(top, [...args, '-F', '-'], { env: identity, input: message })).trim();
}

// The person's own name on the result commit when Git knows it; AgentDesk otherwise.
async function personIdentity(top) {
  const name = (await git(top, ['config', 'user.name'], { allowFail: true })).stdout.trim();
  const email = (await git(top, ['config', 'user.email'], { allowFail: true })).stdout.trim();
  if (!name || !email) return IDENTITY;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

async function startSnapshot(root, taskId) {
  checkTask(taskId);
  const top = await topLevel(root);
  const busy = await busyState(top);
  const head = await revParse(top, 'HEAD');
  const branch = await currentBranch(top);
  const { tree, skipped } = await folderTree(top, head);
  const commit = await commitTree(top, tree, head ? [head] : [], `AgentDesk 开始快照 ${taskId}\n`);
  await git(top, ['update-ref', 'refs/agentdesk/start/' + taskId, commit]);
  return { commit, head, branch, detached: !branch && Boolean(head), busy, skipped, root: top };
}

// Only what the sandbox lacks: everything after the last snapshot it confirmed (refs/agentdesk/synced/<key>).
async function bundleStart(root, taskId, file, { syncKey = 'default', full = false } = {}) {
  checkTask(taskId);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(syncKey)) throw new Error('invalid_sync_key');
  const top = await topLevel(root);
  const start = await revParse(top, 'refs/agentdesk/start/' + taskId);
  if (!start) throw new Error('start_snapshot_missing');
  const synced = full ? null : await revParse(top, 'refs/agentdesk/synced/' + syncKey);
  const args = ['bundle', 'create', '-q', file, 'refs/agentdesk/start/' + taskId];
  if (synced && synced !== start) args.push('^' + synced);
  await git(top, args);
  return { file, start, incremental: Boolean(synced && synced !== start), basis: synced };
}
async function markSynced(root, taskId, syncKey = 'default') {
  checkTask(taskId);
  const top = await topLevel(root);
  const start = await revParse(top, 'refs/agentdesk/start/' + taskId);
  if (start) await git(top, ['update-ref', 'refs/agentdesk/synced/' + syncKey, start]);
}

// Three-way merge of trees without touching the folder: { tree } or { conflicts: [paths] }.
async function mergeTrees(top, base, ours, theirs) {
  const { code, stdout } = await git(top, ['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', '--merge-base=' + base, ours, theirs], { allowFail: true });
  const parts = stdout.split('\0');
  if (code === 0) return { tree: parts[0].trim() };
  if (code === 1) return { conflicts: [...new Set(parts.slice(1).filter(Boolean))], tree: parts[0].trim() };
  throw new Error('git_merge_tree_failed');
}

// 「用 AI 的版本覆盖」: the merged tree with every conflicted path taken as the AI left it (or removed, when the AI
// removed it). Paths without a conflict keep the normal three-way result. Built in a throwaway index.
async function preferTheirs(top, tree, theirs, paths) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-force-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    await git(top, ['read-tree', tree], { env });
    for (const file of paths) {
      const entry = (await git(top, ['ls-tree', '-z', theirs, '--', file])).split('\0')[0];
      const match = /^(\d+) blob ([0-9a-f]+)\t/.exec(entry || '');
      await git(top, ['update-index', '--force-remove', '--', file], { env, allowFail: true });
      if (match) await git(top, ['update-index', '--add', '--cacheinfo', `${match[1]},${match[2]},${file}`], { env });
    }
    return (await git(top, ['write-tree'], { env })).trim();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ---- §4.1 checks on what the AI changed (start → result), before it reaches the person's folder ----
// Nothing here stops a merge except an unsafe symbolic link, which is left out on its own.
const SECRET_LINES = [
  ['private_key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
  ['aws_key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['github_token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/],
  ['gitlab_token', /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ['slack_token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ['api_key', /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/],
  ['password', /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i],
];
const ENTROPY_CANDIDATE = /["'`]([A-Za-z0-9+/=_-]{32,})["'`]/g;
function entropy(text) {
  const counts = new Map();
  for (const char of text) counts.set(char, (counts.get(char) || 0) + 1);
  let bits = 0;
  for (const count of counts.values()) { const p = count / text.length; bits -= p * Math.log2(p); }
  return bits;
}
// One finding per line; the secret itself is never returned, only where it is and what it looks like.
function secretKind(line) {
  for (const [kind, pattern] of SECRET_LINES) if (pattern.test(line)) return kind;
  for (const match of line.matchAll(ENTROPY_CANDIDATE)) {
    const value = match[1];
    if (/^[0-9a-f]+$/i.test(value)) continue;   // hashes, commit ids
    if (/[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value) && entropy(value) > 4.5) return 'high_entropy';
  }
  return '';
}

const SENSITIVE = [
  ['git_hooks', /(?:^|\/)(?:\.husky\/|\.githooks\/|\.pre-commit-config\.ya?ml$|lefthook\.ya?ml$|\.lefthook\.ya?ml$)/],
  ['ci', /^(?:\.github\/workflows\/|\.github\/actions\/|\.gitlab-ci\.yml$|\.circleci\/|azure-pipelines\.ya?ml$|Jenkinsfile$|\.travis\.yml$|\.buildkite\/|bitbucket-pipelines\.yml$)/],
  ['build_script', /(?:^|\/)(?:setup\.py|setup\.cfg|Makefile|GNUmakefile|CMakeLists\.txt|[^/]*\.gradle(?:\.kts)?|gradlew|build\.sh|install\.sh|binding\.gyp|build\.rs|Rakefile|\.npmrc|\.yarnrc(?:\.yml)?)$/],
  ['dependencies', /(?:^|\/)(?:requirements[^/]*\.txt|Pipfile(?:\.lock)?|pyproject\.toml|poetry\.lock|uv\.lock|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|Gemfile(?:\.lock)?|composer\.(?:json|lock)|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Podfile(?:\.lock)?|Package\.swift|Package\.resolved|pom\.xml)$/],
];
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepack', 'postpack'];
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'overrides', 'resolutions'];

async function blob(top, rev, file) {
  const { code, stdout } = await git(top, ['cat-file', 'blob', `${rev}:${file}`], { allowFail: true });
  return code === 0 ? stdout : null;
}

function packageChanges(before, after) {
  const parse = (text) => { try { return JSON.parse(text || '{}') || {}; } catch { return {}; } };
  const a = parse(before), b = parse(after);
  const out = [];
  const scripts = LIFECYCLE.filter((name) => (a.scripts || {})[name] !== (b.scripts || {})[name]);
  if (scripts.length) out.push({ kind: 'build_script', detail: scripts.join(', ') });
  const deps = DEP_FIELDS.filter((name) => JSON.stringify(a[name] || null) !== JSON.stringify(b[name] || null));
  if (deps.length) out.push({ kind: 'dependencies', detail: deps.join(', ') });
  return out;
}

// A link is unsafe when its target is absolute or climbs out of the project with "..".
function linkEscapes(file, target) {
  if (!target || path.posix.isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target) || target.startsWith('\\')) return true;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(file), target.replace(/\\/g, '/')));
  return joined === '..' || joined.startsWith('../');
}

// What the AI changed: the files, unsafe links taken out (a new tree without them), secrets and sensitive changes.
async function inspectResult(top, start, result) {
  const raw = (await git(top, ['diff-tree', '-r', '-z', '--no-renames', '--raw', start, result])).split('\0');
  const files = [];
  const links = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const meta = raw[i].replace(/^:/, '').split(' ');
    const file = raw[i + 1];
    if (!file || meta.length < 5) continue;
    const [, newMode, , newSha, status] = meta;
    files.push({ path: file, status: status[0] });
    if (newMode === '120000' && status[0] !== 'D') {
      const target = (await git(top, ['cat-file', 'blob', newSha])).toString();
      if (linkEscapes(file, target)) links.push({ path: file, target: target.slice(0, 200) });
    }
  }
  let clean = result;
  if (links.length) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-index-'));
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    try {
      await git(top, ['read-tree', result], { env });
      for (const link of links) {
        const old = (await git(top, ['ls-tree', '-z', start, '--', link.path])).split('\0')[0];
        if (old) {
          const [mode, , sha] = old.split('\t')[0].split(' ');
          await git(top, ['update-index', '--add', '--cacheinfo', `${mode},${sha},${link.path}`], { env });
        } else await git(top, ['update-index', '--force-remove', '--', link.path], { env });
      }
      const tree = (await git(top, ['write-tree'], { env })).trim();
      clean = await commitTree(top, tree, [result], 'AgentDesk: unsafe links left out\n');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  // Secrets: only lines the AI added, with file and line number.
  const secrets = [];
  const patch = await git(top, ['diff', '--no-color', '--no-ext-diff', '-U0', '--no-renames', start, clean, '--'], { maxBuffer: 256 * 1024 * 1024 });
  let file = '', line = 0;
  for (const text of patch.split('\n')) {
    if (text.startsWith('+++ ')) { file = text.startsWith('+++ b/') ? text.slice(6) : ''; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (text.startsWith('+') && file) {
      const kind = text.length < 4000 ? secretKind(text.slice(1)) : '';
      if (kind && secrets.length < 50) secrets.push({ path: file, line, kind });
      line += 1;
    }
  }
  // Newly added files that look like keys count too, whatever their content.
  for (const item of files) if (item.status === 'A' && SECRET.test(item.path) && !secrets.some((s) => s.path === item.path)) secrets.push({ path: item.path, line: 0, kind: 'secret_file' });
  const sensitive = [];
  for (const item of files) {
    if (links.some((link) => link.path === item.path)) continue;
    if (/(?:^|\/)package\.json$/.test(item.path)) {
      for (const change of packageChanges(await blob(top, start, item.path), await blob(top, clean, item.path))) sensitive.push({ path: item.path, ...change });
      continue;
    }
    const hit = SENSITIVE.find(([, pattern]) => pattern.test(item.path));
    if (hit) sensitive.push({ path: item.path, kind: hit[0] });
  }
  return { clean, files: files.filter((item) => !links.some((link) => link.path === item.path)), links, secrets, sensitive };
}

// A two-tree checkout may silently replace ignored files. Check new paths against
// the actual folder, including directory/file transitions, before moving any ref.
async function occupiedPath(top, base, next) {
  const added = (await git(top, ['diff', '--no-renames', '--name-only', '--diff-filter=A', '-z', base, next])).split('\0').filter(Boolean);
  if (!added.length) return false;
  const tracked = new Set((await git(top, ['ls-tree', '-r', '-z', '--name-only', base])).split('\0'));
  for (const file of added) {
    const parts = file.split('/');
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? prefix + '/' + part : part;
      if (tracked.has(prefix)) break;
      const entry = await fs.promises.lstat(path.join(top, prefix)).catch((err) => {
        if (err.code !== 'ENOENT') throw err;
      });
      if (!entry) break;
      if (prefix === file || !entry.isDirectory()) return true;
    }
  }
  return false;
}

async function checkedOutElsewhere(top, ref) {
  return (await git(top, ['worktree', 'list', '--porcelain', '-z'])).split('\0').includes('branch ' + ref);
}

async function mergeBack(root, { taskId, title, body = '', branch, bundle, preferAi = false }) {
  checkTask(taskId);
  const top = await topLevel(root);
  if (await busyState(top)) return { ok: false, error: 'repository_busy' };
  const start = await revParse(top, 'refs/agentdesk/start/' + taskId);
  if (!start) return { ok: false, error: 'start_snapshot_missing' };
  if (bundle) await git(top, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', bundle, `refs/heads/agentdesk/result/${taskId}:refs/agentdesk/result/${taskId}`, '--force']);
  const result = await revParse(top, 'refs/agentdesk/result/' + taskId);
  if (!result) return { ok: false, error: 'result_missing' };
  if (await revParse(top, 'refs/agentdesk/merged/' + taskId)) return { ok: false, error: 'already_merged' };
  if (!branch) return { ok: false, error: 'branch_required' };
  const ref = 'refs/heads/' + branch;
  const before = await revParse(top, ref);
  if (!before) return { ok: false, error: 'branch_missing' };
  const onTarget = (await currentBranch(top)) === branch;
  if (!onTarget && await checkedOutElsewhere(top, ref)) return { ok: false, error: 'branch_in_use' };
  // The save point: what the folder holds right now, committed on the branch (only when something is uncommitted).
  let save = before;
  let skipped = [];
  if (onTarget) {
    const folder = await folderTree(top, before);
    skipped = folder.skipped;
    const beforeTree = (await git(top, ['rev-parse', before + '^{tree}'])).trim();
    if (folder.tree !== beforeTree) save = await commitTree(top, folder.tree, [before], `AgentDesk 保存点：${title} 合并前\n`);
  }
  const checked = await inspectResult(top, start, result);
  const merged = await mergeTrees(top, start, save, checked.clean);
  const overwritten = merged.conflicts && preferAi ? merged.conflicts : [];
  if (overwritten.length) merged.tree = await preferTheirs(top, merged.tree, checked.clean, overwritten);
  else if (merged.conflicts) return { ok: false, error: 'merge_conflict', conflicts: merged.conflicts.slice(0, 50) };
  if (merged.tree === (await git(top, ['rev-parse', save + '^{tree}'])).trim()) return { ok: false, error: 'nothing_to_merge' };
  const message = `AgentDesk：${title}\n\n${String(body).trim()}\n`.replace(/\n{3,}$/, '\n');
  const commit = await commitTree(top, merged.tree, [save], message, { identity: await personIdentity(top) });
  let indexTree;
  if (onTarget) {
    if (await occupiedPath(top, save, commit)) return { ok: false, error: 'untracked_would_be_overwritten' };
    indexTree = (await git(top, ['write-tree'])).trim();
    await git(top, ['read-tree', save]);   // the index matches the save point; the folder already does
    await git(top, ['update-index', '-q', '--refresh'], { allowFail: true });
    // Two-tree merge: the folder and index move from the save point to the result; a file that is not tracked and
    // would be overwritten stops it before anything changes.
    try { await git(top, ['read-tree', '-m', '-u', save, commit]); }
    catch (error) {
      await git(top, ['read-tree', indexTree]);
      return { ok: false, error: 'untracked_would_be_overwritten', detail: error.message };
    }
  }
  const refs = [`update ${ref} ${commit} ${before}`, `update refs/tags/agentdesk/save/${taskId} ${save}`,
    `update refs/agentdesk/pre/${taskId} ${before}`, `update refs/agentdesk/merged/${taskId} ${commit}`];
  if (indexTree) refs.push(`update refs/agentdesk/index/${taskId} ${indexTree}`);
  else refs.push(`delete refs/agentdesk/index/${taskId}`);
  await git(top, ['update-ref', '--stdin'], { input: refs.join('\n') + '\n' });
  return { ok: true, commit, savePoint: save, savedChanges: save !== before, onTarget, skipped, overwritten: overwritten.slice(0, 50),
    files: checked.files.slice(0, 500), fileCount: checked.files.length, links: checked.links, secrets: checked.secrets, sensitive: checked.sensitive };
}

async function undoMerge(root, { taskId, title = '', branch }) {
  checkTask(taskId);
  const top = await topLevel(root);
  if (await busyState(top)) return { ok: false, error: 'repository_busy' };
  const merged = await revParse(top, 'refs/agentdesk/merged/' + taskId);
  const save = await revParse(top, 'refs/tags/agentdesk/save/' + taskId);
  const pre = await revParse(top, 'refs/agentdesk/pre/' + taskId);
  if (!merged || !save || !pre) return { ok: false, error: 'not_merged' };
  if (!branch) return { ok: false, error: 'branch_required' };
  const ref = 'refs/heads/' + branch;
  const head = await revParse(top, ref);
  if (!head) return { ok: false, error: 'branch_missing' };
  const onTarget = (await currentBranch(top)) === branch;
  if (!onTarget && await checkedOutElsewhere(top, ref)) return { ok: false, error: 'branch_in_use' };
  // Everything as it is now, so the undo itself can be undone.
  const now = onTarget ? (await folderTree(top, head)).tree : (await git(top, ['rev-parse', head + '^{tree}'])).trim();
  const keep = await commitTree(top, now, [head], `AgentDesk 撤销前：${title}\n`);
  await git(top, ['update-ref', 'refs/agentdesk/before-undo/' + taskId, keep]);
  const dirty = onTarget && now !== (await git(top, ['rev-parse', head + '^{tree}'])).trim();
  const staged = onTarget && (await git(top, ['diff', '--cached', '--quiet', head], { allowFail: true })).code !== 0;
  if (staged) return { ok: false, error: 'uncommitted_changes', keptAt: keep };
  if (head === merged) {
    // Nothing came after: the branch goes back to before the merge and the folder to the save point (the person's
    // uncommitted changes of that moment are uncommitted again).
    if (onTarget) {
      if (dirty) return { ok: false, error: 'uncommitted_changes', keptAt: keep };
      if (await occupiedPath(top, head, save)) return { ok: false, error: 'untracked_would_be_overwritten' };
      await git(top, ['read-tree', head]);
      await git(top, ['update-index', '-q', '--refresh'], { allowFail: true });
      await git(top, ['read-tree', '-m', '-u', head, save]);
      await git(top, ['update-ref', '-m', 'AgentDesk undo', ref, pre, head]);
      const index = await git(top, ['rev-parse', '-q', '--verify', 'refs/agentdesk/index/' + taskId + '^{tree}'], { allowFail: true });
      await git(top, ['read-tree', index.code === 0 ? index.stdout.trim() : pre]);
      await git(top, ['update-index', '-q', '--refresh'], { allowFail: true });
    } else await git(top, ['update-ref', '-m', 'AgentDesk undo', ref, pre, head]);
    await git(top, ['update-ref', '-d', 'refs/agentdesk/merged/' + taskId]);
    return { ok: true, mode: 'reset', branch, keptAt: keep };
  }
  // Other commits came after: only this task's commit is taken back, as a new commit.
  const parent = (await git(top, ['rev-parse', merged + '^'])).trim();
  const reverted = await mergeTrees(top, merged, head, parent);
  if (reverted.conflicts) return { ok: false, error: 'undo_conflict', conflicts: reverted.conflicts.slice(0, 50), keptAt: keep };
  const commit = await commitTree(top, reverted.tree, [head], `撤销 AgentDesk：${title}\n\nThis reverts commit ${merged}.\n`, { identity: await personIdentity(top) });
  if (onTarget) {
    if (await occupiedPath(top, head, commit)) return { ok: false, error: 'untracked_would_be_overwritten' };
    await git(top, ['update-index', '-q', '--refresh'], { allowFail: true });
    try { await git(top, ['read-tree', '-m', '-u', head, commit]); }
    catch (error) { return { ok: false, error: 'uncommitted_changes', detail: error.message, keptAt: keep }; }
  }
  await git(top, ['update-ref', '-m', 'AgentDesk undo', ref, commit, head]);
  await git(top, ['update-ref', '-d', 'refs/agentdesk/merged/' + taskId]);
  return { ok: true, mode: 'revert', commit, branch, keptAt: keep };
}

// Every per-task ref AgentDesk keeps in the person's repository (the save point is a tag).
const TASK_REFS = ['refs/agentdesk/start/', 'refs/agentdesk/result/', 'refs/agentdesk/merged/', 'refs/agentdesk/pre/',
  'refs/agentdesk/index/', 'refs/agentdesk/before-undo/', 'refs/tags/agentdesk/save/'];
const KEEP_DAYS = 30;

// Deletes the marks of tasks whose start snapshot is older than `days` (by its commit time), and marks left without a
// start snapshot once they are that old themselves. Returns the task ids cleared. Only refs change: no checkout,
// no branch, no working-folder file is touched.
async function pruneOld(root, { days = KEEP_DAYS, now = Date.now() } = {}) {
  const top = await topLevel(root);
  const cutoff = (now - days * 86400_000) / 1000;
  const out = await git(top, ['for-each-ref', '--format=%(refname) %(objectname) %(*committerdate:unix) %(committerdate:unix)', ...TASK_REFS]);
  const byTask = new Map();
  for (const line of out.split('\n').filter(Boolean)) {
    const [ref, object, tagged, own] = line.split(' ');
    const prefix = TASK_REFS.find((item) => ref.startsWith(item));
    const id = prefix && ref.slice(prefix.length);
    if (!id || !TASK.test(id)) continue;
    const entry = byTask.get(id) || { refs: [], start: null, oldest: Infinity };
    const time = Number(tagged || own) || Infinity;
    entry.refs.push({ ref, object });
    if (prefix === 'refs/agentdesk/start/') entry.start = time;
    entry.oldest = Math.min(entry.oldest, time);
    byTask.set(id, entry);
  }
  const cleared = [];
  const lines = [];
  for (const [id, entry] of byTask) {
    if (!((entry.start ?? entry.oldest) < cutoff)) continue;
    cleared.push(id);
    for (const { ref, object } of entry.refs) lines.push(`delete ${ref} ${object}`);
  }
  if (lines.length) await git(top, ['update-ref', '--stdin'], { input: lines.join('\n') + '\n' });
  return cleared;
}

module.exports = { pruneOld, startSnapshot, bundleStart, markSynced, mergeBack, undoMerge, inspectResult, linkEscapes, secretKind, SECRET, MAX_NEW_FILE, git, SHA };
