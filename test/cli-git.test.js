const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// cli-git.py is a Python script inside the CLI sandbox; it is driven here through a small Python harness.
const script = path.join(__dirname, '..', 'orchestrator', 'cli-git.py');
const python = (code) => {
  const run = spawnSync('python3', ['-I', '-c', `
import importlib.util, json, os, sys, socket, threading, tempfile, base64
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('cligit', ${JSON.stringify(script)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
g.mac_path = lambda value: os.path.realpath(value).replace('/fakepc', '', 1) if os.path.realpath(value).startswith('/fakepc/') else None
g.os.isatty = lambda fd: False
os.environ['AGENTDESK_PC_GIT'] = 'darwin'
${code}
`], { encoding: 'utf8', cwd: '/' });
  if (run.status !== 0) throw new Error(run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').pop());
};
const usable = process.platform !== 'win32' && spawnSync('python3', ['-c', 'pass']).status === 0;

test('cli-git: only plain git commands about the Mac project go to the Mac', { skip: !usable && 'needs python3' }, () => {
  const decisions = python(`
os.getcwd = lambda: '/fakepc/Users/me/project'
cases = [['status', '--porcelain'], ['-C', 'sub', 'log', '-1'], ['commit', '-m', 'x'], ['commit'], ['add', '-p'],
  ['apply', 'x.patch'], ['hash-object', '--stdin'], ['diff', '/tmp/a'], ['diff', '/Users/me/project/a'], ['--git-dir=/x', 'status'],
  ['rebase', '-i', 'HEAD~2'], ['-c', 'core.quotePath=false', 'ls-files'], ['credential-osxkeychain', 'get'], ['show', '-']]
print(json.dumps([g.plan(list(c)) and g.plan(list(c))['cwd'] for c in cases]))`);
  assert.deepEqual(decisions, ['/Users/me/project', '/Users/me/project/sub', '/Users/me/project', null, null,
    null, null, null, '/Users/me/project', null, null, '/Users/me/project', null, null]);
  const elsewhere = python(`
os.getcwd = lambda: '/tmp'
print(json.dumps(g.plan(['status'])))`);
  assert.equal(elsewhere, null, 'a folder of the sandbox itself stays here');
  const env = python(`
os.getcwd = lambda: '/fakepc/Users/me/project'
os.environ['GIT_DIR'] = '/x'
print(json.dumps(g.plan(['status'])))`);
  assert.equal(env, null, 'GIT_* locations are sandbox paths');
});

test('cli-git: the Mac answers with output and exit code; no answer means the real git runs here', { skip: !usable && 'needs python3' }, () => {
  const answered = python(`
folder = tempfile.mkdtemp(); g.SOCKET = os.path.join(folder, 's')
server = socket.socket(socket.AF_UNIX); server.bind(g.SOCKET); server.listen(1)
def serve():
    conn, _ = server.accept(); request = json.loads(conn.makefile().readline())
    conn.sendall((json.dumps({'type': 'ack'}) + '\\n').encode())
    conn.sendall((json.dumps({'type': 'result', 'code': 3, 'stdout': base64.b64encode(('ran ' + ' '.join(request['args'])).encode()).decode(), 'stderr': ''}) + '\\n').encode())
    conn.close()
threading.Thread(target=serve, daemon=True).start()
print(json.dumps(g.remote({'cwd': '/Users/me/project', 'args': ['status']})))`);
  assert.equal(answered.code, 3);
  assert.equal(Buffer.from(answered.stdout, 'base64').toString(), 'ran status');
  const silent = python(`
folder = tempfile.mkdtemp(); g.SOCKET = os.path.join(folder, 's')
server = socket.socket(socket.AF_UNIX); server.bind(g.SOCKET); server.listen(1)
print(json.dumps(g.remote({'cwd': '/Users/me/project', 'args': ['status']})))`);
  assert.equal(silent, null, 'an AgentDesk that never acknowledges: run here');
  const missing = python(`
g.SOCKET = '/nonexistent/socket'
print(json.dumps(g.remote({'cwd': '/Users/me/project', 'args': ['status']})))`);
  assert.equal(missing, null, 'no bridge: run here');
});

test('cli-git: the caller\'s GIT_* settings go along as git options; unknown or path ones keep git here', { skip: !usable && 'needs python3' }, () => {
  const sent = python(`
os.getcwd = lambda: '/fakepc/Users/me/project'
os.environ.update({'GIT_CONFIG_COUNT': '2', 'GIT_CONFIG_KEY_0': 'core.hooksPath', 'GIT_CONFIG_VALUE_0': '/dev/null',
  'GIT_CONFIG_KEY_1': 'gc.auto', 'GIT_CONFIG_VALUE_1': '0', 'GIT_CONFIG_PARAMETERS': "'help.autocorrect=0' 'fetch.bundleURI='",
  'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_TERMINAL_PROMPT': '0', 'GIT_SSH_COMMAND': 'false', 'GIT_LFS_SKIP_SMUDGE': '1'})
os.environ.update({'GIT_TRACE2': '', 'GIT_TRACE2_PERF': '0'})
print(json.dumps([g.plan(['status']), g.plan(['fetch']), g.plan(['checkout', 'main']), g.plan(['remote', 'get-url', 'origin']) is not None,
  g.plan(['remote', 'update']) is None]))`);
  assert.deepEqual(sent[0].args.slice(0, -1).sort(), ['-c', '-c', '-c', '-c', '--no-replace-objects', 'core.hooksPath=/dev/null',
    'fetch.bundleURI=', 'gc.auto=0', 'help.autocorrect=0'].sort());
  assert.equal(sent[0].args.at(-1), 'status');
  assert.equal(sent[1], null, 'network commands keep the network settings here');
  assert.equal(sent[2], null, 'so do checkouts (LFS)');
  assert.equal(sent[3], true, 'remote get-url only reads the configuration');
  assert.equal(sent[4], true, 'remote update reaches the remote');
  const unknown = python(`
os.getcwd = lambda: '/fakepc/Users/me/project'
os.environ['GIT_SOMETHING_NEW'] = 'x'
print(json.dumps(g.plan(['status'])))`);
  assert.equal(unknown, null);
  const tracing = python(`
os.getcwd = lambda: '/fakepc/Users/me/project'
os.environ['GIT_TRACE2_EVENT'] = '/tmp/trace.json'
print(json.dumps(g.plan(['status'])))`);
  assert.equal(tracing, null, 'tracing into a sandbox file stays here');
});
