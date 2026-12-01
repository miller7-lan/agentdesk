const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execute, CommandRuns } = require('./command-runs');
const { setTimeout: delay } = require('node:timers/promises');
const { homedir, tmpdir } = require('node:os');
const { MAX_PATCH } = require('./task-output');
const { messageId } = require('./transport');
const { attachmentRoot, attachmentLimit, idPattern } = require('./attachments');
const { readBatch, writeBatch, editFile } = require('./file-batch');
const { searchFiles } = require('./file-search');
const { installSnapshot, buildCopy, regularFile } = require('./test-snapshot');
const { GroupLocal } = require('./group-local');
const projectGit = require('./project-git');

const GROUP_OPERATIONS = new Set(['group_capabilities', 'group_shell', 'copy_sync', 'copy_diff', 'copy_remove', 'env_fix_apply', 'env_fix_revert', 'outside_restore']);
const GROUP_PROJECT_WRITES = new Set(['env_fix_apply', 'env_fix_revert']);
const CHUNK = 64 * 1024;
const MAX_FILE = 20 * 1024 * 1024;
const MAX_PROJECT_SNAPSHOT = 8 * 1024 * 1024;
const LARGE_NEW_FILE = 2 * 1024 * 1024;
const sha = (data) => createHash('sha256').update(data).digest('hex');
const validDigest = (value) => /^[a-f0-9]{64}$/.test(value);

// Content search for agents: finds lines containing the query in text files under a project path.
// Skips symlinks, version-control and dependency folders, binary files and files over 1 MB; capped in
// files visited, matches and response size like the name search.
const GREP_SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.cache']);
async function grep(start, body, skip = () => false) {
  if (typeof body.query !== 'string' || !body.query || body.query.length > 200) throw new Error('invalid_query');
  const sensitive = body.caseSensitive === true;
  const needle = sensitive ? body.query : body.query.toLowerCase();
  const matches = [];
  let visited = 0;
  let size = 0;
  let truncated = false;
  async function scan(file, rel) {
    const stat = await fs.stat(file);
    if (stat.size > 1024 * 1024) return;
    const bytes = await fs.readFile(file);
    if (bytes.subarray(0, 8000).includes(0)) return;
    const lines = bytes.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      if (!(sensitive ? lines[index] : lines[index].toLowerCase()).includes(needle)) continue;
      const text = lines[index].trim().slice(0, 200);
      size += rel.length + text.length + 24;
      matches.push({ path: rel, line: index + 1, text });
      if (matches.length >= 200 || size >= 12000) { truncated = true; return; }
    }
  }
  async function walk(dir, prefix) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (truncated) return;
      if (++visited > 5000) { truncated = true; return; }
      if (entry.isSymbolicLink() || GREP_SKIP.has(entry.name.toLowerCase()) || skip(path.join(dir, entry.name))) continue;
      const rel = prefix + entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), rel + '/');
      else if (entry.isFile()) await scan(path.join(dir, entry.name), rel);
    }
  }
  if ((await fs.stat(start)).isDirectory()) await walk(start, body.path ? body.path + '/' : '');
  else await scan(start, body.path);
  return { matches, truncated };
}

// The lead may ask for the read-only "computer" location: the person's home folder, mounted volumes and
// temporary folders. Writes and commands never use it. System locations and credential stores stay out,
// including everything under ~/Library on macOS and the Windows credential folders.
const HOME = homedir();
const REAL_HOME = realSync(HOME);
const TEMP_ROOTS = [...new Set([tmpdir(), realSync(tmpdir()), '/tmp', '/private/tmp'])];
const ALLOWED_ROOTS = [...new Set([HOME, REAL_HOME, '/Volumes', ...TEMP_ROOTS])];
const SYSTEM_ROOTS = process.platform === 'win32'
  ? [process.env.SystemRoot, 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', 'C:\\$Recycle.Bin',
    'C:\\Recovery', 'C:\\System Volume Information', 'C:\\PerfLogs', 'C:\\Windows.old']
  : ['/System', '/Library', '/usr', '/bin', '/sbin', '/etc', '/private/etc', '/var', '/private/var', '/opt',
    '/Applications', '/dev', '/cores', '/private/cores', '/private/auditd', '/private/db', '/private/log',
    '/private/root', '/private/Network', '/lib', '/lib64', '/boot', '/proc', '/sys', '/root', '/run', '/snap'];
const HOME_DENY = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.agentdesk', '.password-store',
  '.codex', '.claude', '.gemini', '.grok', '.config/grok', '.config/gh', '.config/gcloud',
  '.local/share/keyrings', 'Library',
  'AppData/Roaming/Microsoft/Credentials', 'AppData/Local/Microsoft/Credentials', 'AppData/Roaming/gcloud',
  'AppData/Roaming/AgentDesk', 'AppData/Local/AgentDesk',
  'AppData/Local/Google/Chrome/User Data', 'AppData/Local/Microsoft/Edge/User Data',
  'AppData/Roaming/Mozilla/Firefox/Profiles',
].flatMap((name) => [path.join(HOME, name), path.join(REAL_HOME, name)]);
const DENY_FILES = new Set(['.netrc', '.npmrc', '.git-credentials', '.pgpass', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']);
const fold = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
const under = (value, root) => value === root || value.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function realSync(value) {
  try { return require('node:fs').realpathSync.native(value); } catch { return value; }
}

function allowedAnywhere(candidate) {
  const value = fold(candidate);
  const temp = TEMP_ROOTS.some((root) => under(value, fold(root)));
  const allowed = process.platform === 'win32'
    ? /^[a-z]:\\/i.test(candidate) && !candidate.startsWith('\\\\')
    : ALLOWED_ROOTS.some((root) => under(value, fold(root)));
  if (!allowed) throw new Error('path_not_allowed');
  if (!temp && SYSTEM_ROOTS.filter(Boolean).some((root) => under(value, fold(path.resolve(root))))) {
    throw new Error('path_not_allowed');
  }
  if (process.platform === 'win32') {
    const drive = path.parse(candidate).root;
    if (/^(?:\$recycle\.bin|system volume information|recovery|perflogs)$/i.test(candidate.slice(drive.length).split(path.sep)[0])) {
      throw new Error('path_not_allowed');
    }
  }
  if (HOME_DENY.some((root) => under(value, fold(root)))) throw new Error('credential_path_denied');
  if (DENY_FILES.has(path.basename(candidate).toLowerCase())) throw new Error('credential_path_denied');
  if (candidate.split(path.sep).some((part) => part.toLowerCase() === '.git')) throw new Error('git_path_denied');
  if (process.platform !== 'win32' && candidate === path.sep) throw new Error('path_not_allowed');
}

const allowedAnywherePath = (value) => { try { allowedAnywhere(value); return true; } catch { return false; } };

// N2 alone (group chat v7 environment fixes inside the project): credential folders and files, AgentDesk's own
// folders and .git stay closed; the project itself may lie anywhere.
function n2Allowed(candidate, extra = []) {
  const value = fold(candidate);
  if (HOME_DENY.some((root) => under(value, fold(root)))) return false;
  if (extra.some((root) => root && under(value, fold(root)))) return false;
  if (DENY_FILES.has(path.basename(candidate).toLowerCase())) return false;
  return !candidate.split(path.sep).some((part) => part.toLowerCase() === '.git');
}

// Inside a folder the person granted for a task (see WindowsOperations.addGrant): the configured limits (allowed
// roots, system folders, the any-folder switches) do not apply there, but credential folders and files and .git
// never open. Symbolic links are resolved first, so they cannot lead outside the granted folder.
async function grantedPath(value, folders, { create = false } = {}) {
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x1f]/.test(value)) throw new Error('invalid_path');
  let requested = value;
  if (/^~[\\/]/.test(requested)) requested = path.join(HOME, requested.slice(2));
  if (!path.isAbsolute(requested)) throw new Error('invalid_path');
  const normalized = path.resolve(requested);
  const real = create ? path.join(await fs.realpath(path.dirname(normalized)), path.basename(normalized)) : await fs.realpath(normalized);
  const value_ = fold(real);
  if (!folders.some((folder) => under(value_, fold(folder)))) return null;
  if (HOME_DENY.some((rootPath) => under(value_, fold(rootPath)))) throw new Error('credential_path_denied');
  if (DENY_FILES.has(path.basename(real).toLowerCase())) throw new Error('credential_path_denied');
  if (real.split(path.sep).some((part) => part.toLowerCase() === '.git')) throw new Error('git_path_denied');
  return real;
}

// Absolute paths for the computer location: "" or "~" means the home folder, "~/..." is expanded, and
// symbolic links are resolved before the allow/deny checks so they cannot reach a forbidden location.
async function anyPath(value) {
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x1f]/.test(value)) throw new Error('invalid_path');
  let requested = value;
  if (requested === '' || requested === '~') requested = HOME;
  else if (/^~[\\/]/.test(requested)) requested = path.join(HOME, requested.slice(2));
  if (!path.isAbsolute(requested)) throw new Error('invalid_path');
  const normalized = path.resolve(requested);
  allowedAnywhere(normalized);
  let actual;
  try { actual = await fs.realpath(normalized); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('invalid_path');
    throw error;
  }
  allowedAnywhere(actual);
  return actual;
}

async function within(root, relative, { missing = false, directory = false } = {}) {
  if (typeof relative !== 'string' || (relative === '' && !directory) || relative.length > 1024 ||
      (relative && relative.split('/').some((part) =>
        !part || /^\.{1,2}$/.test(part) || part.toLowerCase() === '.git' ||
        /[\\:<>"|?*\x00-\x1f]/.test(part) || /[ .]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))) throw new Error('invalid_path');
  let target = root;
  const parts = relative ? relative.split('/') : [];
  for (const [index, part] of parts.entries()) {
    target = path.join(target, part);
    try {
      const entry = await fs.lstat(target);
      if (entry.isSymbolicLink()) throw new Error('symlink_denied');
      const resolved = await fs.realpath(target);
      const resolvedRelative = path.relative(root, resolved);
      if (resolvedRelative.startsWith('..' + path.sep) || resolvedRelative === '..' || path.isAbsolute(resolvedRelative)) {
        throw new Error('path_escape');
      }
    } catch (error) {
      if (error.code !== 'ENOENT' || index !== parts.length - 1 || !missing) throw error;
    }
  }
  return target;
}

async function version(filename) {
  const stat = await fs.lstat(filename);
  if (stat.isDirectory()) return { type: 'directory', version: sha(String(stat.mtimeMs)), size: 0 };
  if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('unsupported_file');
  return { type: 'file', version: sha(await fs.readFile(filename)), size: stat.size };
}

async function checkVersion(filename, expected) {
  if (expected !== null && !validDigest(expected)) throw new Error('expected_version_required');
  const current = await version(filename).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if ((current?.version ?? null) !== expected) throw new Error('version_conflict');
  return current;
}

class WindowsOperations {
  constructor({ config, store, desktop, recycle }) {
    this.config = config;
    this.store = store;
    this.desktop = desktop;
    this.recycle = recycle;
    this.commands = new CommandRuns();
    this.startingCommands = new Map();
    this.busyStreams = new Set();
    this.activeTests = new Set();
    this.busy = new Set();
    // Group chat v7 on this computer (group-local.js); VPS2 asks for it only with the matching group switch on.
    this.group = new GroupLocal({
      git: (...args) => this.git(...args), projectSnapshot: (root, signal) => this.projectSnapshot(root, signal),
      allowedPath: (target) => n2Allowed(target, [config.stateDir]), stream: (taskId, id) => this.stream(taskId, id),
      streamPath: (id) => this.streamPath(id), saveArtifact: (taskId, bytes) => this.saveArtifact(taskId, bytes), commands: this.commands,
    }, { stateDir: config.stateDir, config });
  }

  async purgeTasks(taskIds) {
    const selected = new Set(taskIds);
    if (taskIds.some(id => this.activeTests.has(id))) throw Error('project_delete_busy');
    this.commands.forgetScopes(scope => selected.has(scope));
    for (const stream of this.store.all('streams')) {
      if (!selected.has(stream.taskId)) continue;
      await fs.rm(this.streamPath(stream.id), { force: true });
    }
    for (const id of taskIds) {
      for (const kind of ['chat-attachments', 'isolated-tests', 'snapshots', 'env-fixes', 'outside-backups']) {
        await fs.rm(path.join(this.config.stateDir, kind, id), { recursive: true, force: true });
      }
      await fs.rm(path.join(this.group.copiesRoot(), id), { recursive: true, force: true });
    }
    this.store.deleteTaskMessages(taskIds);
    return { deleted: true };
  }

  async call(frame) {
    const { task_id: taskId, message_id: requestId, kind, body } = frame;
    if (kind === 'task.status' && body.operation === 'stream_status') {
      const record = this.stream(taskId, body.stream_id);
      return { stream_id: body.stream_id, next_offset: record.offset, state: record.closed ? 'complete' : 'open' };
    }
    if (kind === 'command.execute' && body.operation === 'status') {
      return this.commands.byKey(taskId, body.request_id) || { state: 'unknown' };
    }
    if (kind === 'command.execute' && body.operation === 'cancel') {
      const starting = this.startingCommands.get(body.request_id);
      if (starting?.taskId === taskId) {
        starting.cancelled = true;
        return { state: 'cancelling' };
      }
      const run = this.commands.cancelKey(taskId, body.request_id);
      return { state: run?.state || 'unknown' };
    }
    if (['stream.open', 'stream.chunk', 'stream.end'].includes(kind)) {
      const id = body.stream_id;
      if (this.busyStreams.has(id)) throw new Error('stream_busy');
      this.busyStreams.add(id);
      try {
        if (kind === 'stream.open') return await this.open(taskId, body);
        if (kind === 'stream.chunk') return await this.chunk(taskId, body);
        return await this.end(taskId, body);
      } finally {
        this.busyStreams.delete(id);
      }
    }
    if (kind === 'file.read' && body.operation === 'artifact') return this.artifact(taskId, body);
    if (kind === 'file.read' && body.operation === 'chat_attachment') {
      if (typeof body.attachmentId !== 'string' || !idPattern.test(body.attachmentId)) throw Error('invalid_attachment');
      const root = await fs.realpath(attachmentRoot(this.config.stateDir, taskId));
      const filename = await within(root, body.attachmentId);
      const info = await fs.stat(filename);
      // Chat attachments go up to the same limit the desktop accepts them with (25 MiB), not the 20 MiB file limit.
      if (!info.isFile() || info.size > attachmentLimit) throw Error('invalid_attachment');
      return this.readChunk(filename, info.size, body.offset);
    }
    const workspaceName = body.workspace;
    const workspace = Object.hasOwn(this.config.workspaces, workspaceName) && this.config.workspaces[workspaceName];
    if (!workspace) throw new Error('workspace_not_authorized');
    if (kind === 'file.patch' && body.operation === 'isolated_test_sync') {
      this.isolatedSpec(workspace, body.command);
      await this.checkTestLocation(workspace);
      const record = this.stream(taskId, body.stream_id);
      if (!record.closed) throw new Error('stream_incomplete');
      const version = await this.withTestLock(taskId, async () =>
        installSnapshot(this.config.stateDir, taskId, await fs.readFile(this.streamPath(body.stream_id))));
      return { version };
    }
    if (kind === 'command.execute' && body.operation === 'run_isolated_test') {
      return this.withTestLock(taskId, () => this.isolatedTest(taskId, requestId, workspace, body));
    }
    if (kind === 'file.read') {
      const roots = workspace.readRoots || {};
      const anyFolder = this.config.readAnyFolder === true || workspace.readAnyFolder === true;
      const project = body.externalOnly && fold(await fs.realpath(workspace.root));
      const inProject = (filename) => Boolean(project && under(fold(filename), project));
      const external = (filename) => {
        if (inProject(filename)) throw new Error('project_snapshot_use_worktree');
        return filename;
      };
      if (body.operation === 'locations') return { locations: [
        ...(!project ? [{ id: 'project', label: '项目' }] : []),
        ...(anyFolder ? [{ id: 'computer', label: this.config.writeAnyFolder === true || workspace.writeAnyFolder === true ? '本机（任意文件夹，改文件的步骤可写）' : '本机（只读）' }] : []),
        ...Object.keys(roots).filter((id) => id !== 'project' && id !== 'computer').map((id) => ({ id, label: id === 'desktop' ? '桌面' : id })),
      ] };
      const selected = body.root ?? 'project';
      const search = body.operation === 'glob' || body.operation === 'grep_context';
      const grep = body.operation === 'grep_context';
      if (selected === 'computer') {
        // The orchestrator only sets anyFolder for the lead; the bridge config must also allow it — or the person
        // granted a folder for this task (read or write), which then opens just that folder.
        const granted = this.grantsFor(taskId, ['read', 'write'], body.stepId).map((grant) => grant.path);
        if ((!anyFolder && !granted.length) || body.anyFolder !== true) throw new Error('read_root_not_authorized');
        const resolve = async (filename) => {
          const viaGrant = granted.length ? await grantedPath(filename, granted).catch((error) => { if (/denied/.test(error.message)) throw error; return null; }) : null;
          if (viaGrant) return external(viaGrant);
          if (!anyFolder) throw new Error('read_root_not_authorized');
          return external(await anyPath(filename));
        };
        if (body.operation === 'read_batch') return readBatch(body.items, resolve);
        if (search) return searchFiles(body, resolve, grep);
        return this.readTarget(await resolve(body.path), body, undefined, inProject);
      }
      if (selected !== 'project' && (typeof selected !== 'string' || !Object.hasOwn(roots, selected))) throw new Error('read_root_not_authorized');
      const readRoot = await fs.realpath(selected === 'project' ? workspace.root : roots[selected]);
      const locate = async (filename, options) => external(await within(readRoot, filename, options));
      if (body.operation === 'read_batch') return readBatch(body.items, locate);
      if (search) {
        const resolve = (filename) => locate(path.relative(readRoot, filename).split(path.sep).join('/'), { directory: true });
        const directory = await locate(body.path, { directory: true });
        return searchFiles({ ...body, path: directory }, resolve, grep);
      }
      return this.readTarget(await locate(body.path, { directory: true }), body, readRoot, inProject);
    }
    // 直接改: a changing step writes the project's own files on this computer, like a single chat. Only inside the
    // project folder and only for a workspace configured writable; everything else keeps the rules below.
    if (kind === 'file.write' && body.root === 'computer' && body.directProject === true) {
      if (workspace.write !== true || body.anyFolder !== true) throw new Error('project_write_denied: this workspace is not writable');
      const project = await fs.realpath(workspace.root);
      const place = (filename, options = {}) => this.anyWritePath(project, filename, { ...options, inProject: true });
      if (body.operation === 'write_batch') return writeBatch(body.items, place);
      if (body.operation === 'edit') {
        const result = await editFile(body, place);
        return { ...result, type: 'file', size: result.bytes };
      }
      return this.writeAnywhere(taskId, project, body, place);
    }
    if (kind === 'file.write' && body.root === 'computer') {
      // Writing in any folder needs both switches on this computer (readAnyFolder and writeAnyFolder) and the
      // orchestrator's anyFolder mark, which it only sets for steps that change files.
      const writable = (this.config.readAnyFolder === true || workspace.readAnyFolder === true) &&
        (this.config.writeAnyFolder === true || workspace.writeAnyFolder === true);
      const grantedWrite = this.grantsFor(taskId, ['write'], body.stepId).map((grant) => grant.path);
      if ((!writable && !grantedWrite.length) || body.anyFolder !== true) throw new Error('read_root_readonly');
      const project = await fs.realpath(workspace.root);
      if (!writable) {
        // Only the folders the person granted for writing in this task.
        const locate = async (filename, { existing = false } = {}) => {
          const target = await grantedPath(filename, grantedWrite, { create: !existing });
          if (!target) throw new Error('path_not_allowed');
          const relative = path.relative(project, target);
          if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
            throw new Error('project_write_denied: change project files in the task workspace; they are applied as a reviewed patch');
          }
          return target;
        };
        if (body.operation === 'write_batch') return writeBatch(body.items, locate);
        if (body.operation === 'edit') {
          const result = await editFile(body, locate);
          return { ...result, type: 'file', size: result.bytes };
        }
        if (body.operation === 'write' && !body.stream_id && typeof body.content === 'string') {
          const { results } = await writeBatch([{ path: body.path, version: body.version ?? null,
            content: body.content, encoding: body.encoding }], locate);
          if (results[0].status !== 'written') throw Error(results[0].error || 'write_failed');
          return { type: 'file', size: results[0].bytes, version: results[0].version };
        }
        return this.writeAnywhere(taskId, project, body, locate);
      }
      // R1 (group chat v7): the previous content of a file outside the project is kept before a step changes it.
      const backups = [];
      const place = async (filename, options) => {
        const target = await this.anyWritePath(project, filename, options);
        if (body.backup === true) {
          const backup = await this.group.backupOutside(taskId, target);
          if (backup) backups.push(backup);
        }
        return target;
      };
      const finish = async (value) => {
        for (const backup of backups) await this.group.noteOutside(taskId, backup).catch(() => {});
        return backups.length && value && typeof value === 'object' ? { ...value, backups: backups.map((backup) => backup.id) } : value;
      };
      if (body.operation === 'write_batch') return finish(await writeBatch(body.items, place));
      if (body.operation === 'edit') {
        const result = await editFile(body, place);
        return finish({ ...result, type: 'file', size: result.bytes });
      }
      return finish(await this.writeAnywhere(taskId, project, body, place));
    }
    if (body.root !== undefined && body.root !== 'project') throw new Error('read_root_readonly');
    const starting = kind === 'command.execute' && body.operation === 'run' ? { taskId, cancelled: false } : null;
    if (starting) this.startingCommands.set(requestId, starting);
    let root;
    try {
      root = await fs.realpath(workspace.root);
      if (starting?.cancelled) throw new Error('command_cancelled');
    } finally { if (starting) this.startingCommands.delete(requestId); }
    if (kind === 'task.request' && body.operation === 'desktop') {
      if (workspace.desktop !== true || !this.desktop.enabled || !/^desktop_(?:click|double_click|right_click|move|drag|scroll|type|press|key|screenshot|mouse_move|mouse_click|mouse_drag|mouse_wheel|snapshot|find|type_text|press_key)$/.test(body.tool)) {
        throw new Error('desktop_not_authorized');
      }
      await this.desktop.specs();
      this.desktop.active.set(requestId, taskId);
      try {
        const reply = await this.desktop.call({ threadId: taskId, turnId: requestId, tool: body.tool, arguments: body.arguments });
        const contentItems = [];
        for (const item of reply.contentItems) {
          if (item.type === 'inputImage') {
            const [, mimeType, data] = /^data:([^;]+);base64,(.*)$/.exec(item.imageUrl) || [];
            if (data) contentItems.push({ type: 'artifact', mimeType, ...await this.saveArtifact(taskId, Buffer.from(data, 'base64')) });
          } else contentItems.push({ type: 'text', text: item.text.slice(0, 10000) });
        }
        return { success: reply.success, contentItems };
      } finally {
        this.desktop.active.delete(requestId);
      }
    }
    const groupOperation = kind === 'command.execute' && GROUP_OPERATIONS.has(body.operation);
    // Group commands and the step's local copy do not hold the project: reading steps run side by side, and a
    // patch waits for nothing (VPS2 holds new commands back while it applies, O2).
    if (groupOperation && !GROUP_PROJECT_WRITES.has(body.operation)) return this.group.call(taskId, requestId, workspace, root, body);
    if (this.busy.has(root)) throw new Error('workspace_busy');
    this.busy.add(root);
    try {
      if (groupOperation) {
        if (!workspace.write) throw new Error('workspace_write_denied');
        return await this.group.call(taskId, requestId, workspace, root, body);
      }
      if (kind === 'command.execute') return await this.command(taskId, requestId, workspace, root, body);
      if (!workspace.write) throw new Error('workspace_write_denied');
      if (kind === 'file.write') return await this.write(taskId, root, body);
      if (kind === 'file.patch' && body.operation === 'apply') return await this.patch(taskId, root, body);
      throw new Error('unsupported_operation');
    } finally {
      this.busy.delete(root);
    }
  }

  async sweepStreams(now = Date.now()) {
    await this.group.sweep(now).catch(() => {});
    for (const stream of this.store.all('streams')) {
      if (stream.id && stream.updated < now - 24 * 60 * 60 * 1000 && !this.busyStreams.has(stream.id)) {
        this.busyStreams.add(stream.id);
        try {
          await fs.rm(this.streamPath(stream.id), { force: true });
          this.store.delete('streams', stream.id);
        } finally {
          this.busyStreams.delete(stream.id);
        }
      }
    }
    const root = path.join(await fs.realpath(this.config.stateDir), 'isolated-tests');
    if (await fs.realpath(root).catch(() => null) !== root) return;
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name) || this.activeTests.has(entry.name)) continue;
      await this.withTestLock(entry.name, async () => {
        const directory = path.join(root, entry.name);
        if (await fs.realpath(directory).catch(() => null) !== directory) return;
        if ((await fs.stat(directory)).mtimeMs < now - 24 * 60 * 60 * 1000) await fs.rm(directory, { recursive: true, force: true });
      });
    }
  }

  async withTestLock(taskId, work) {
    if (this.activeTests.has(taskId)) throw new Error('isolated_test_busy');
    this.activeTests.add(taskId);
    try { return await work(); }
    finally { this.activeTests.delete(taskId); }
  }

  stream(taskId, id) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('invalid_stream');
    const record = this.store.get('streams', id);
    if (!record || record.taskId !== taskId) throw new Error('unknown_stream');
    return record;
  }

  streamPath(id) {
    return path.join(this.config.stateDir, 'streams', id);
  }

  async open(taskId, { stream_id: id, size }) {
    if (!/^[0-9a-f-]{36}$/.test(id) || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE) throw new Error('invalid_stream');
    const existing = this.store.get('streams', id);
    if (existing) {
      if (existing.taskId !== taskId || existing.size !== size) throw new Error('stream_conflict');
      return { next_offset: existing.offset };
    }
    const allocated = this.store.all('streams').reduce((sum, stream) => sum + stream.size, 0);
    if (allocated + size > 1024 * 1024 * 1024) throw new Error('stream_capacity');
    await fs.mkdir(path.dirname(this.streamPath(id)), { recursive: true });
    await fs.writeFile(this.streamPath(id), '', { flag: 'wx', mode: 0o600 });
    this.store.put('streams', id, { id, taskId, size, offset: 0, updated: Date.now() });
    return { next_offset: 0 };
  }

  async chunk(taskId, { stream_id: id, offset, data, sha256 }) {
    const record = this.stream(taskId, id);
    const bytes = decode(data);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > record.offset ||
        !bytes.length || offset + bytes.length > record.size || sha(bytes) !== sha256) throw new Error('invalid_chunk');
    const file = await fs.open(this.streamPath(id), 'r+');
    try {
      if (offset < record.offset) {
        if (offset + bytes.length > record.offset) throw new Error('chunk_conflict');
        const check = Buffer.alloc(bytes.length);
        await file.read(check, 0, check.length, offset);
        if (!bytes.equals(check)) throw new Error('chunk_conflict');
        return { next_offset: record.offset };
      }
      if (record.closed) throw new Error('stream_closed');
      if ((await file.write(bytes, 0, bytes.length, offset)).bytesWritten !== bytes.length) throw new Error('short_write');
      await file.sync();
      record.offset += bytes.length;
      this.store.put('streams', id, { ...record, updated: Date.now() });
      return { next_offset: record.offset };
    } finally {
      await file.close();
    }
  }

  async end(taskId, { stream_id: id, size, sha256 }) {
    const record = this.stream(taskId, id);
    const bytes = await fs.readFile(this.streamPath(id));
    if (record.size !== size || record.offset !== size || bytes.length !== size || sha(bytes) !== sha256) throw new Error('stream_checksum_mismatch');
    this.store.put('streams', id, { ...record, closed: true, updated: Date.now() });
    return { size, sha256 };
  }

  async saveArtifact(taskId, bytes) {
    const id = randomUUID();
    await this.open(taskId, { stream_id: id, size: bytes.length });
    await fs.writeFile(this.streamPath(id), bytes);
    this.store.put('streams', id, { id, taskId, size: bytes.length, offset: bytes.length, closed: true, updated: Date.now() });
    return { stream_id: id, size: bytes.length, sha256: sha(bytes) };
  }

  async artifact(taskId, body) {
    const record = this.stream(taskId, body.stream_id);
    if (!record.closed) throw new Error('stream_incomplete');
    return this.readChunk(this.streamPath(body.stream_id), record.size, body.offset);
  }

  async readChunk(filename, size, offset = 0) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw new Error('invalid_offset');
    const file = await fs.open(filename, 'r');
    try {
      const chunk = Buffer.alloc(Math.min(size - offset, CHUNK));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      if (bytesRead !== chunk.length) throw new Error('file_changed');
      return { offset, size, data: chunk.toString('base64'), sha256: sha(chunk) };
    } finally {
      await file.close();
    }
  }

  async readTarget(filename, body, root, skip = () => false) {
    if (body.operation === 'stat') return version(filename);
    if (body.operation === 'list' || body.operation === 'search') {
      const items = [];
      const search = body.operation === 'search';
      let visited = 0;
      let responseSize = 0;
      if (search && (typeof body.query !== 'string' || !body.query || body.query.length > 200)) throw new Error('invalid_query');
      async function walk(dir, prefix) {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          if (++visited > 10000 || items.length >= 500 || responseSize >= 12000) return;
          if (entry.isSymbolicLink() || entry.name.toLowerCase() === '.git' || skip(path.join(dir, entry.name))) continue;
          const rel = prefix + entry.name;
          if (!search || rel.toLowerCase().includes(body.query.toLowerCase())) {
            responseSize += rel.length + 35;
            items.push({ path: rel, directory: entry.isDirectory() });
          }
          if (search && entry.isDirectory()) {
            await walk(root === undefined ? path.join(dir, entry.name) : await within(root, rel, { directory: true }), rel + '/');
          }
        }
      }
      await walk(filename, body.path ? body.path + '/' : '');
      return { items, truncated: visited > 10000 || items.length >= 500 || responseSize >= 12000 };
    }
    if (body.operation === 'grep') {
      return grep(filename, body, (entry) => skip(entry) || (root === undefined && !allowedAnywherePath(entry)));
    }
    if (body.operation !== 'read') throw new Error('unsupported_file_operation');
    const metadata = await version(filename);
    if (metadata.type !== 'file' || (body.version && metadata.version !== body.version)) throw new Error('version_conflict');
    return { ...await this.readChunk(filename, metadata.size, body.offset), version: metadata.version };
  }

  // A file or folder anywhere the computer location allows, by absolute path. The same checks as reading
  // (system, credential and .git paths refused; links resolved first) apply to the target and to its folder,
  // which must exist. The project folder itself only changes through reviewed patches. Overwrites name the
  // version they replace; deletions go to the trash.
  // ---------- access the person approved on this computer ----------
  // Recorded only from the desktop's local control socket when the person clicks「允许」(service.js startBridge),
  // never from VPS2: VPS2 can only remove grants (when a task ends). Kinds: "read" and "write" a folder, or
  // "command" (an exact program and arguments, run in the project folder without a shell).
  static GRANT_HOURS = 6;
  async addGrant(grant) {
    const kind = grant?.kind;
    if (!['read', 'write', 'command'].includes(kind) || typeof grant.taskId !== 'string' || !/^[\w-]{1,64}$/.test(grant.taskId)) throw new Error('invalid_grant');
    // Tied to one task of one group chat: it never applies to another group, another task or a single chat.
    const record = { id: 'g' + randomUUID().slice(0, 8), taskId: grant.taskId, ...(grant.stepId && { stepId: grant.stepId }), kind, created: Date.now(), expires: Date.now() + WindowsOperations.GRANT_HOURS * 3600_000,
      ...(typeof grant.group === 'string' && grant.group.length <= 200 && { group: grant.group }) };
    if (kind === 'command') {
      if (!Array.isArray(grant.argv) || !grant.argv.length || grant.argv.length > 40 ||
          grant.argv.some((arg) => typeof arg !== 'string' || !arg || arg.length > 1000 || /[\x00]/.test(arg))) throw new Error('invalid_grant');
      record.argv = grant.argv;
      record.workspace = typeof grant.workspace === 'string' ? grant.workspace : undefined;
    } else {
      if (typeof grant.path !== 'string' || !path.isAbsolute(grant.path)) throw new Error('invalid_grant');
      const folder = await fs.realpath(path.resolve(grant.path));
      if (!(await fs.stat(folder)).isDirectory()) throw new Error('invalid_grant');
      if (HOME_DENY.some((rootPath) => under(fold(folder), fold(rootPath))) || folder === path.parse(folder).root) throw new Error('credential_path_denied');
      record.path = folder;
    }
    this.store.put('grants', record.id, record);
    return record;
  }
  grantsFor(taskId, kinds, stepId) {
    const now = Date.now();
    if (typeof this.store?.all !== 'function') return [];
    return this.store.all('grants').filter((grant) => {
      if (grant.expires <= now) { this.store.delete('grants', grant.id); return false; }
      return grant.taskId === taskId && (!grant.stepId || grant.stepId === stepId) && kinds.includes(grant.kind);
    });
  }
  revokeGrants(taskId) {
    if (typeof this.store?.all !== 'function') return;
    for (const grant of this.store.all('grants')) if (grant.taskId === taskId) this.store.delete('grants', grant.id);
  }

  async anyWritePath(project, value, { existing = false, inProject = false } = {}) {
      if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x1f]/.test(value)) throw new Error('invalid_path');
      let requested = value;
      if (/^~[\\/]/.test(requested)) requested = path.join(HOME, requested.slice(2));
      if (!path.isAbsolute(requested)) throw new Error('invalid_path');
      const target = existing ? await anyPath(requested) : path.join(await anyPath(path.dirname(path.resolve(requested))), path.basename(requested));
      allowedAnywhere(target);
      if (/^\.{1,2}$/.test(path.basename(target))) throw new Error('invalid_path');
      const relative = path.relative(project, target);
      const inside = relative !== '' && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
      // 直接改 (the person chose it, the orchestrator marks the step): only inside the project folder.
      if (inProject) {
        if (!inside) throw new Error('path_not_in_project');
        return target;
      }
      if (relative === '' || inside) {
        throw new Error('project_write_denied: change project files in the task workspace; they are applied as a reviewed patch');
      }
      return target;
  }

  async writeAnywhere(taskId, project, body, place = (value, options) => this.anyWritePath(project, value, options)) {
    const key = 'any:' + body.path;
    if (this.busy.has(key)) throw new Error('workspace_busy');
    this.busy.add(key);
    try {
      if (body.operation === 'mkdir') {
        const target = await place(body.path);
        await checkVersion(target, null);
        await fs.mkdir(target);
        return version(target);
      }
      if (body.operation === 'move') {
        const source = await place(body.path, { existing: true });
        await checkVersion(source, body.version);
        const destination = await place(body.destination);
        await checkVersion(destination, null);
        await fs.rename(source, destination);
        return version(destination);
      }
      if (body.operation === 'delete') {
        const target = await place(body.path, { existing: true });
        await checkVersion(target, body.version);
        if (!this.recycle) throw new Error('recycle_unavailable');
        await this.recycle(target);
        return { deleted: true };
      }
      if (body.operation !== 'write') throw new Error('invalid_file_operation');
      const target = await place(body.path);
      const current = await checkVersion(target, body.version);
      if (current?.type === 'directory') throw new Error('invalid_file_operation');
      const record = this.stream(taskId, body.stream_id);
      if (!record.closed) throw new Error('stream_incomplete');
      const temporary = path.join(path.dirname(target), '.agentdesk-' + randomUUID());
      try {
        await fs.copyFile(this.streamPath(body.stream_id), temporary, require('node:fs').constants.COPYFILE_EXCL);
        await checkVersion(target, body.version);
        await fs.rename(temporary, target);
      } finally {
        await fs.rm(temporary, { force: true });
      }
      return version(target);
    } finally {
      this.busy.delete(key);
    }
  }

  async write(taskId, root, body) {
    const filename = await within(root, body.path, { missing: true });
    const current = await checkVersion(filename, body.version);
    if (body.operation === 'mkdir' && !current) {
      await fs.mkdir(filename);
    } else if (body.operation === 'move' && current) {
      const destination = await within(root, body.destination, { missing: true });
      await checkVersion(destination, null);
      await fs.rename(filename, destination);
      return version(destination);
    } else if (body.operation === 'delete' && current) {
      if (!this.recycle) throw new Error('recycle_unavailable');
      await this.recycle(filename);
      return { deleted: true };
    } else if (body.operation === 'write' && current?.type !== 'directory') {
      const record = this.stream(taskId, body.stream_id);
      if (!record.closed) throw new Error('stream_incomplete');
      const temporary = path.join(path.dirname(filename), '.agentdesk-' + randomUUID());
      try {
        await fs.copyFile(this.streamPath(body.stream_id), temporary, require('node:fs').constants.COPYFILE_EXCL);
        await checkVersion(filename, body.version);
        await fs.rename(temporary, filename);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    } else {
      throw new Error('invalid_file_operation');
    }
    return version(filename);
  }

  // Which git this Bridge runs: config.git, PATH, then the usual install folders (a Git installed while the app
  // runs is not on its PATH yet). A miss is remembered for a minute so a Mac without the command line tools is
  // not asked again for every request.
  async findGit(signal, fresh = false) {
    const now = Date.now();
    if (!fresh && this.gitFound && (this.gitFound.binary || now - this.gitFound.at < 60000)) return this.gitFound.binary ? this.gitFound : null;
    const found = await projectGit.findGit(this.config, signal || new AbortController().signal);
    this.gitFound = found ? { ...found, at: now } : { at: now };
    return found;
  }

  async git(root, args, signal, env, limit) {
    const found = this.config.git ? { binary: this.config.git } : await this.findGit(signal);
    if (!found) throw new Error('git_missing');
    try {
      return await execute(root, found.binary, ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args], 30000, signal, env, limit);
    } catch (error) {
      if (error.code === 'ENOENT') { this.gitFound = null; throw new Error('git_missing'); }
      if (error.message === 'command_timeout') throw new Error('git_timeout');
      throw error;
    }
  }

  async projectGitState(root, signal, fresh = false) {
    const found = await this.findGit(signal, fresh);
    return projectGit.projectCheck({ git: (...args) => this.git(...args), found }, root, signal);
  }

  async baseline(root, signal) {
    const head = await this.git(root, ['rev-parse', 'HEAD'], signal);
    const status = await this.git(root, ['status', '--porcelain'], signal);
    if (head.code || status.code) throw new Error('git_status_failed');
    return { head: head.stdout.trim(), clean: !status.stdout };
  }

  // The project as it is now: HEAD plus every change in the working folder — tracked changes, deletions and new
  // files that .gitignore does not exclude — built in a temporary index, so the person's staging area is never
  // touched. Secret-looking files (.env, keys, certificates) are left out of the snapshot and named in
  // `skipped`, instead of failing the whole task.
  async projectSnapshot(root, signal) {
    const plain = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'agentdesk-snapshot-'));
    const env = { ...plain, GIT_INDEX_FILE: path.join(directory, 'index') };
    const command = async (args, environment = env) => {
      const result = await this.git(root, args, signal, environment, MAX_PROJECT_SNAPSHOT + 1);
      if (result.code !== 0) throw new Error('project_snapshot_failed');
      if (result.truncated || Buffer.byteLength(result.stdout) > MAX_PROJECT_SNAPSHOT) throw new Error('project_snapshot_too_large');
      return result.stdout;
    };
    const sensitive = (filename) => /(?:^|[\\/])(?:\.env(?:\..*)?|[^\\/]+\.(?:pem|pfx|p12|key))$/i.test(filename);
    try {
      const head = (await command(['rev-parse', 'HEAD'], plain)).trim();
      if (await command(['ls-files', '--unmerged'], plain)) throw new Error('project_snapshot_unmerged');
      const diff = ['-c', 'core.quotePath=true', 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv',
        '--no-renames', '--ignore-submodules=none'];
      // The temporary index starts as a copy of the project's own, so Git reuses its file stat cache: from an empty
      // index (read-tree) `add --all` hashes every file again, which took over 30 s on a large project. The second
      // stage() below builds on the first one's index. A copy Git cannot use (split index…) falls back to read-tree.
      let seeded = false;
      try {
        const own = (await command(['rev-parse', '--git-path', 'index'], plain)).trim();
        const index = path.resolve(root, own);
        const before = await fs.stat(index);
        await fs.copyFile(index, env.GIT_INDEX_FILE);
        // Git checks same-timestamp entries against the index timestamp. A newly dated copy
        // could hide a same-size edit made just after staging, especially on macOS.
        const indexTime = Math.floor(before.mtimeMs / 1000);
        await fs.utimes(env.GIT_INDEX_FILE, indexTime, indexTime);
        seeded = true;
      } catch { /* no index yet */ }
      let staged = false;
      let exclude = [];
      const stage = async () => {
        if (!seeded && !staged) await command(['read-tree', head]);
        try {
          await command(['add', '--all', '--', '.', ...exclude]);
        } catch (error) {
          // A timeout is not retried: the stopped git leaves its index.lock, and a second run would take as long.
          if (!seeded || staged || signal?.aborted || error.message === 'git_timeout') throw error;
          seeded = false;
          await command(['read-tree', head]);
          await command(['add', '--all', '--', '.', ...exclude]);
        }
        staged = true;
        const skipped = [];
        let changed = await command([...diff, '--raw', '-z', head]);
        let records = changed.split('\0');
        for (let index = 0; index + 1 < records.length; index += 2) {
          const [oldMode, newMode] = records[index].split(' ');
          if (oldMode === ':160000' || newMode === '160000') throw new Error('project_snapshot_submodule');
          const relative = records[index + 1];
          const filename = path.resolve(root, relative);
          if (!under(fold(filename), fold(root))) throw new Error('project_snapshot_sensitive_path');
          // The patch can contain both the old and new contents of a changed file: secrets stay out of it.
          if (!allowedAnywherePath(filename) || sensitive(filename)) skipped.push(relative);
        }
        if (skipped.length) {
          await command(['reset', '-q', head, '--', ...skipped.map((relative) => ':(literal)' + relative)]);
          changed = await command([...diff, '--raw', '-z', head]);
        }
        return { changed, skipped };
      };
      // Before anything is read or hashed: what is new or changed, by size only (stat). Far over the limit (large
      // documents, videos…) it is refused at once, instead of hashing it all into the project's .git first.
      // New files over 2 MiB (documents, media…) are left out of the snapshot instead of failing it: the lead is told
      // which, and reads them on demand with the file tools. Only what remains must fit.
      const untracked = new Set((await command(['ls-files', '-z', '-o', '--exclude-standard'], plain)).split('\0').filter(Boolean));
      const modified = (await command(['ls-files', '-z', '-m'], plain)).split('\0').filter(Boolean);
      const large = [];
      let early = 0;
      for (const relative of new Set([...untracked, ...modified])) {
        const size = await fs.lstat(path.resolve(root, relative)).then((info) => (info.isFile() ? info.size : 0), () => 0);
        if (untracked.has(relative) && size > LARGE_NEW_FILE) { large.push(relative); continue; }
        early += size;
        if (early > MAX_PROJECT_SNAPSHOT * 8) throw new Error('project_snapshot_too_large');
      }
      if (large.length > 500) throw new Error('project_snapshot_too_large');
      exclude = large.map((relative) => ':(exclude,literal)' + relative);
      const { changed, skipped: secret } = await stage();
      const skipped = [...large, ...secret];
      // Size first: a binary patch of large uncommitted files (videos, rendered frames) can take minutes to build only
      // to be refused as too large. Files that together are far over the limit are refused straight away.
      const records = changed.split('\0');
      let total = 0;
      for (let index = 0; index + 1 < records.length; index += 2) {
        if (records[index].endsWith(' D')) continue;
        total += await fs.stat(path.resolve(root, records[index + 1])).then((info) => info.size, () => 0);
        if (total > MAX_PROJECT_SNAPSHOT * 8) throw new Error('project_snapshot_too_large');
      }
      const patch = await command([...diff, '--binary', head]);
      if (patch.includes('\ufffd')) throw new Error('project_snapshot_encoding');
      const bytes = Buffer.from(patch);
      // Nothing moved while it was taken (a commit, a save half-written).
      if ((await command(['rev-parse', 'HEAD'], plain)).trim() !== head || (await stage()).changed !== changed) throw new Error('plan_workspace_changed');
      return { head, version: sha(bytes), bytes, skipped };
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async syncBundle(taskId, root, body, signal) {
    const haves = Array.isArray(body.haves) ? body.haves.filter((sha) => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)).slice(0, 400) : [];
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    const head = (await this.git(root, ['rev-parse', 'HEAD'], signal, env)).stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error('git_status_failed');
    // Only commits this repository knows can mark the boundary; the rest of the mirror's tips are ignored.
    const known = [];
    for (const sha of haves) if ((await this.git(root, ['cat-file', '-e', sha + '^{commit}'], signal, env)).code === 0) known.push(sha);
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'agentdesk-sync-'));
    try {
      const file = path.join(directory, 'head.bundle');
      const result = await this.git(root, ['bundle', 'create', file, 'HEAD', ...known.map((sha) => '^' + sha)], signal, env);
      if (result.code !== 0) throw new Error('project_sync_failed');
      const bytes = await fs.readFile(file);
      if (bytes.length > MAX_FILE) throw new Error('project_sync_too_large');
      return { head, artifact: await this.saveArtifact(taskId, bytes), incremental: known.length > 0 };
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async reviewDiff(root, signal) {
    const { head } = await this.baseline(root, signal);
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'agentdesk-review-'));
    try {
      // 临时索引包括未跟踪文件，保留工作区真正的暂存区。
      const env = { ...process.env, GIT_INDEX_FILE: path.join(directory, 'index'), GIT_OPTIONAL_LOCKS: '0' };
      for (const args of [['read-tree', head], ['add', '--all']]) {
        if ((await this.git(root, args, signal, env)).code !== 0) throw new Error('review_snapshot_failed');
      }
      const result = await this.git(root, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', head], signal, env, MAX_PATCH);
      if (result.code !== 0) throw new Error('review_snapshot_failed');
      if (result.truncated || Buffer.byteLength(result.stdout) > MAX_PATCH) throw new Error('patch_too_large');
      if ((await this.baseline(root, signal)).head !== head) throw new Error('plan_workspace_changed');
      return { base: head, patch: result.stdout };
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async patch(taskId, root, body) {
    const record = this.stream(taskId, body.stream_id);
    if (!record.closed) throw new Error('stream_incomplete');
    const signal = new AbortController().signal;
    const verify = async () => {
      if (body.snapshotVersion === undefined) {
        const { clean, head } = await this.baseline(root, signal);
        if (!clean || head !== body.base) throw new Error('version_conflict');
      } else {
        const { head, version } = await this.projectSnapshot(root, signal);
        if (head !== body.base || version !== body.snapshotVersion) throw new Error('plan_workspace_changed');
      }
    };
    await verify();
    const filename = this.streamPath(body.stream_id);
    const args = ['apply', '--binary', '--whitespace=nowarn', ...(body.snapshotVersion === undefined ? ['--index'] : []), filename];
    if ((await this.git(root, ['apply', '--check', ...args.slice(1)], signal)).code !== 0) throw new Error('patch_conflict');
    if (body.snapshotVersion !== undefined) await verify();
    if ((await this.git(root, args, signal)).code !== 0) throw new Error('patch_apply_failed');
    return { applied: true, base: body.base };
  }

  async command(taskId, id, workspace, root, body) {
    const controller = new AbortController();
    if (body.operation === 'git_baseline') return this.baseline(root, controller.signal);
    // Group chat asks before planning whether the project can be snapshotted; the two writes below run only after
    // the person clicked 「初始化项目」 / 「安装 Git」 in the group (VPS2 sends confirmed: true).
    // The folder goes along: steps that read or change the project on this computer need its path.
    if (body.operation === 'git_project_check') return { ...(await this.projectGitState(root, controller.signal, body.fresh === true)), root };
    if (body.operation === 'git_init_project') {
      if (body.confirmed !== true) throw new Error('command_not_authorized');
      if (!workspace.write) throw new Error('workspace_write_denied');
      const found = await this.findGit(controller.signal, true);
      return projectGit.initProject({ git: (...args) => this.git(...args), found }, root, controller.signal);
    }
    if (body.operation === 'git_install') {
      if (body.confirmed !== true) throw new Error('command_not_authorized');
      if (await this.findGit(controller.signal, true)) return { installed: true, git: this.gitFound.version };
      const result = await projectGit.installGit(controller.signal);
      const found = await this.findGit(controller.signal, true);
      return { installed: Boolean(found), git: found?.version || null, started: result.started === true, output: result.output };
    }
    // VPS2's mirror lacks the commit this project is on (a local commit not pushed yet): pack only what is missing
    // into a Git bundle — the mirror names the commits it already has — for VPS2 to fetch.
    if (body.operation === 'git_sync_bundle') return this.syncBundle(taskId, root, body, controller.signal);
    if (body.operation === 'grants_revoke') { this.revokeGrants(taskId); return { revoked: true }; }
    if (body.operation === 'git_project_snapshot' || body.operation === 'git_project_snapshot_status') {
      const { head, version, bytes, skipped } = await this.projectSnapshot(root, controller.signal);
      if (body.operation === 'git_project_snapshot_status') return { head, version };
      const current = await this.projectSnapshot(root, controller.signal);
      if (current.head !== head || current.version !== version) throw new Error('plan_workspace_changed');
      return { head, version, artifact: bytes.length ? await this.saveArtifact(taskId, bytes) : null,
        ...(skipped.length && { skipped: skipped.slice(0, 50) }) };
    }
    // Where this workspace sits inside the folder the read-only mount serves (the home folder, "/"-separated),
    // or null when it is outside it.
    if (body.operation === 'mount_info') {
      const base = this.config.mountRoot || homedir();
      const relative = path.relative(base, root);
      return { relative: !relative || relative.startsWith('..') || path.isAbsolute(relative) ? (relative ? null : '') : relative.split(path.sep).join('/') };
    }
    if (body.operation === 'git_review_diff') return this.reviewDiff(root, controller.signal);
    // Agents see and run only the commands this workspace lists in agentCommands (empty by default).
    const forAgents = Array.isArray(workspace.agentCommands) ? workspace.agentCommands.filter((name) => Array.isArray(workspace.commands?.[name])) : [];
    // Commands the person approved for this task (exact program and arguments) are listed and run like configured ones.
    const grantedCommands = this.grantsFor(taskId, ['command'], body.stepId).filter((grant) => !grant.workspace || workspace === this.config.workspaces?.[grant.workspace]);
    if (body.operation === 'list_agent_commands') {
      return { commands: [...forAgents.map((name) => ({ name, program: path.basename(workspace.commands[name][0]), args: workspace.commands[name].slice(1, 21) })),
        ...grantedCommands.map((grant) => ({ name: 'granted-' + grant.id, program: path.basename(grant.argv[0]), args: grant.argv.slice(1, 21), temporary: true }))] };
    }
    const grantedCommand = typeof body.command === 'string' && body.command.startsWith('granted-') &&
      grantedCommands.find((grant) => 'granted-' + grant.id === body.command);
    if (body.permission === 'agent' && !forAgents.includes(body.command) && !grantedCommand) throw new Error('command_not_enabled_for_agents');
    const spec = grantedCommand ? grantedCommand.argv : Object.hasOwn(workspace.commands || {}, body.command) && workspace.commands[body.command];
    if (body.operation !== 'run' || !['development', 'agent'].includes(body.permission) || !Array.isArray(spec) ||
        !spec.length || spec.some((arg) => typeof arg !== 'string') ||
        !Number.isSafeInteger(body.timeout_ms) || body.timeout_ms < 1 || body.timeout_ms > 900000) {
      throw new Error('command_not_authorized');
    }
    // M2 (group chat v7, credentialSandbox): on a Mac the command runs with AgentDesk's own key folders closed;
    // credential folders stay open, as in a native single chat (the user's choice: finish the work first).
    const argv = body.credentialSandbox === true && this.group.platform.platform === 'mac'
      ? this.group.platform.wrap(spec, { credentials: false, extra: [this.config.stateDir].filter(Boolean) }) : spec;
    const result = await this.commands.start({ scope: taskId, key: id, name: body.command, argv, cwd: root, timeout: body.timeout_ms });
    const { code, stdout, stderr, truncated } = result;
    if (code === null) throw new Error(result.error);
    if (body.progress === true) return result;
    return { code, stdout, stderr, ...(truncated && { truncated }) };
  }

  isolatedSpec(workspace, name) {
    const spec = Object.hasOwn(workspace.isolatedCommands || {}, name) && workspace.isolatedCommands[name];
    if (!spec || !Array.isArray(spec.runner) || !spec.runner.length || !path.isAbsolute(spec.runner[0]) ||
        spec.runner.some((arg) => typeof arg !== 'string') ||
        (spec.artifacts !== undefined && (!Array.isArray(spec.artifacts) || spec.artifacts.length > 10 ||
          spec.artifacts.some((file) => typeof file !== 'string')))) throw new Error('isolated_test_not_authorized');
    return spec;
  }

  async checkTestLocation(workspace) {
    const project = fold(await fs.realpath(workspace.root));
    const state = fold(await fs.realpath(this.config.stateDir));
    if (under(path.join(state, 'isolated-tests'), project)) throw new Error('invalid_test_workspace');
  }

  async isolatedTest(taskId, id, workspace, body) {
    const spec = this.isolatedSpec(workspace, body.command);
    await this.checkTestLocation(workspace);
    const directory = await buildCopy(this.config.stateDir, taskId, body.version);
    try {
      const result = await this.commands.start({ scope: taskId, key: id, name: body.command,
        argv: spec.runner, cwd: directory, timeout: 300000 });
      if (!Number.isInteger(result.code)) throw new Error(result.error || 'isolated_test_failed');
      const artifacts = [];
      if (result.code === 0) for (const relative of spec.artifacts || []) {
        const filename = await regularFile(directory, relative);
        if ((await fs.stat(filename)).size > MAX_FILE) throw new Error('test_artifact_too_large');
        const bytes = await fs.readFile(filename);
        if (bytes.length > MAX_FILE) throw new Error('test_artifact_too_large');
        artifacts.push({ name: relative, ...await this.saveArtifact(taskId, bytes) });
      }
      const { code, stdout, stderr, truncated } = result;
      return { code, stdout, stderr, truncated, version: body.version, artifacts };
    } finally {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function decode(data) {
  if (typeof data !== 'string' || data.length > Math.ceil(CHUNK / 3) * 4) throw new Error('invalid_chunk');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data || bytes.length > CHUNK) throw new Error('invalid_chunk');
  return bytes;
}

class RemoteFiles {
  constructor(endpoint) {
    this.endpoint = endpoint;
  }

  call(route, id, kind, body, timeout, signal, requestId = messageId()) {
    signal?.throwIfAborted();
    return this.endpoint.request(route, id, kind, body, timeout, requestId, signal);
  }

  async runCommand(route, taskId, body, { id = messageId(), signal, onStatus = () => {} } = {}) {
    signal?.throwIfAborted();
    const firstRoute = route();
    const done = new AbortController();
    let sequence = -1;
    let terminalPublished = false;
    const isolated = body.operation === 'run_isolated_test';
    // Group chat v7: the group command's own reply (location, enforcement, a change of the original) is the result.
    const grouped = body.operation === 'group_shell';
    const publish = (snapshot) => {
      try { onStatus({ ...snapshot, requestId: id }); } catch { /* an activity preview must not change the command result */ }
    };
    const follow = async () => {
      while (!done.signal.aborted) {
        await delay(1200, undefined, { signal: done.signal });
        const status = await this.call(route(), taskId, 'command.execute', {
          operation: 'status', request_id: id,
        }, 1500, done.signal).catch(() => null);
        if (done.signal.aborted) return;
        if (!status || status.state === 'unknown' || ((isolated || grouped) && status.finishedAt)) {
          const receipt = await this.call(route(), taskId, 'task.status', {
            operation: 'operation_status', request_id: id,
          }, 1500, done.signal).catch(() => null);
          if (receipt?.state === 'finished') {
            if (receipt.kind === 'error') throw Object.assign(new Error(receipt.outcome.error), { remoteConfirmed: true });
            return receipt.outcome.value;
          }
          continue;
        }
        if (status.sequence > sequence) {
          sequence = status.sequence;
          publish(status);
        }
        if (status.finishedAt) return status;
      }
    };
    const cancelAlternate = () => {
      const current = route();
      if (current !== firstRoute) this.call(current, taskId, 'command.execute', {
        operation: 'cancel', request_id: id,
      }, 5000).catch(() => {});
    };
    signal?.addEventListener('abort', cancelAlternate, { once: true });
    try {
      const result = await Promise.race([
        this.endpoint.request(firstRoute, taskId, 'command.execute', { ...body, progress: true }, body.timeout_ms + 10000, id, signal),
        follow(),
      ]);
      terminalPublished = true;
      if (result.finishedAt) publish(result);
      else publish({ ...result, name: body.command, state: result.code === 0 ? 'completed' : 'failed' });
      if (!Number.isInteger(result.code)) throw Object.assign(new Error(result.error || 'command_failed'), { remoteConfirmed: true });
      if (isolated) return result;
      const { code, stdout, stderr, truncated } = result;
      if (grouped) {
        const { location, enforcement, originalChanged } = result;
        return { code, stdout, stderr, ...(truncated && { truncated }), location, enforcement, ...(originalChanged && { originalChanged }) };
      }
      return { code, stdout, stderr, ...(truncated && { truncated }) };
    } catch (error) {
      if (!terminalPublished) publish({
        name: body.command, state: signal?.aborted ? 'unknown' : error.message === 'command_cancelled' ? 'cancelled' :
          error.message === 'command_timeout' ? 'timed_out' : error.remoteConfirmed ? 'failed' : 'unknown',
        error: error.message,
      });
      throw error;
    } finally {
      done.abort();
      signal?.removeEventListener('abort', cancelAlternate);
    }
  }

  async upload(route, taskId, bytes, id = randomUUID(), signal) {
    if (bytes.length > MAX_FILE) throw new Error('file_too_large');
    const opened = await this.call(route, taskId, 'stream.open', { stream_id: id, size: bytes.length }, undefined, signal);
    if (!Number.isSafeInteger(opened.next_offset) || opened.next_offset < 0 || opened.next_offset > bytes.length ||
        (opened.next_offset !== bytes.length && opened.next_offset % CHUNK)) throw new Error('invalid_stream_offset');
    for (let offset = opened.next_offset; offset < bytes.length; offset += CHUNK) {
      const chunk = bytes.subarray(offset, offset + CHUNK);
      await this.call(route, taskId, 'stream.chunk', {
        stream_id: id, offset, data: chunk.toString('base64'), sha256: sha(chunk),
      }, undefined, signal);
    }
    await this.call(route, taskId, 'stream.end', { stream_id: id, size: bytes.length, sha256: sha(bytes) }, undefined, signal);
    return id;
  }

  async download(route, taskId, body, signal, limit = MAX_FILE) {
    const chunks = [];
    let size;
    let version = body.version;
    for (let offset = 0; size === undefined || offset < size;) {
      const chunk = await this.call(route, taskId, 'file.read', { ...body, version, offset }, undefined, signal);
      const bytes = decode(chunk.data);
      size ??= chunk.size;
      version ??= chunk.version;
      if (!Number.isSafeInteger(size) || size > limit || size < 0 || chunk.size !== size ||
          chunk.offset !== offset || chunk.sha256 !== sha(bytes) || (!bytes.length && offset < size) ||
          offset + bytes.length > size || (chunk.version && chunk.version !== version)) throw new Error('invalid_download');
      chunks.push(bytes);
      offset += bytes.length;
    }
    const buffer = Buffer.concat(chunks);
    if ((version || body.sha256) && sha(buffer) !== (version || body.sha256)) throw new Error('download_checksum_mismatch');
    return buffer;
  }

  async patch(route, taskId, workspace, base, bytes, requestId, signal, snapshotVersion) {
    const id = await this.upload(route, taskId, bytes);
    signal?.throwIfAborted();
    return this.endpoint.request(route, taskId, 'file.patch',
      { operation: 'apply', workspace, base, stream_id: id, ...(snapshotVersion !== undefined && { snapshotVersion }) },
      120000, requestId, signal);
  }

  async syncIsolatedTest(route, taskId, workspace, command, bytes, streamId, signal) {
    const id = await this.upload(route, taskId, bytes, streamId, signal);
    return this.call(route, taskId, 'file.patch', {
      operation: 'isolated_test_sync', workspace, command, stream_id: id,
    }, 120000, signal);
  }

  runIsolatedTest(route, taskId, workspace, command, version, options) {
    return this.runCommand(route, taskId, {
      operation: 'run_isolated_test', workspace, command, version, timeout_ms: 300000,
    }, options);
  }
}

module.exports = { WindowsOperations, RemoteFiles, within };
