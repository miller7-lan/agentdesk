// Codex 0.173 opens with server/discover (MCP 2026-07-28) and starts MCP servers with a fixed environment.
// 2026-12-03: the server answered server/discover with a tool result, so Codex dropped it, and the scope never
// reached it, so Codex group steps had no agentdesk tools and no local_shell_run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

function talk(args, frames) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, [path.join(__dirname, '..', 'orchestrator', 'mcp.js'), ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const lines = out.trim().split('\n').filter(Boolean);
      if (lines.length >= frames.filter((frame) => frame.id !== undefined).length) { child.kill(); resolve(lines.map((line) => JSON.parse(line))); }
    });
    child.on('error', reject);
    for (const frame of frames) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  });
}

test('an unknown method such as server/discover is a JSON-RPC error, so the client falls back to initialize', async () => {
  const [discover, init, list] = await talk(['/nonexistent.sock', 'cap', 'local-write'], [
    { id: 0, method: 'server/discover', params: {} },
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { id: 2, method: 'tools/list', params: {} },
  ]);
  assert.equal(discover.error?.code, -32601);
  assert.equal(discover.result, undefined);
  assert.equal(init.result.serverInfo.name, 'agentdesk-windows');
  assert.ok(list.result.tools.some((tool) => tool.name === 'local_shell_run'), 'the scope given as an argument exposes the shell');
});

test('Codex gets the MCP scope as a server argument, since it passes no custom environment to MCP servers', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ad-codex-mcp-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fake-codex.js');
  const argsFile = path.join(dir, 'args.json');
  await fs.writeFile(bin, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));
`, { mode: 0o755 });
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (file, args, options) => spawn(process.execPath, [file, ...args], options));
  const { runAdapter } = require('../orchestrator/adapters');
  await runAdapter({ name: 'codex', config: { bin, env: { PATH: process.env.PATH } }, cwd: dir, prompt: 'p', readonly: false, timeout: 30000,
    signal: new AbortController().signal, log: path.join(dir, 'c.log'), onSession() {},
    mcp: { socket: '/x.sock', capability: 'cap', scope: 'local-write' } });
  const args = JSON.parse(await fs.readFile(argsFile, 'utf8'));
  const serverArgs = args.find((arg) => arg.startsWith('mcp_servers.agentdesk_windows.args='));
  assert.ok(serverArgs, args.join(' '));
  assert.deepEqual(JSON.parse(serverArgs.slice(serverArgs.indexOf('=') + 1)).slice(1), ['/x.sock', 'cap', 'local-write']);
  // Codex runs with approval policy never: the scope's tools are approved, or the first command fails as "requires approval".
  assert.ok(args.includes('mcp_servers.agentdesk_windows.tools.local_shell_run.approval_mode="approve"'), args.join(' '));
  assert.ok(!args.some((arg) => /tools\.local_env_fix\./.test(arg)), 'a tool the scope does not have is not approved');
});
