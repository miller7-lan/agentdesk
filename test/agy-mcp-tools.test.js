// Antigravity only calls MCP tools listed in its own mcp_config.json; the server decides per step what is exposed.
// 2026-12-03: the list missed local_shell_run, so host-fix could not run anything on the Mac.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { providerSettings } = require('../orchestrator/service');
const { toolNames } = require('../orchestrator/mcp');

test('Antigravity is allowed every agentdesk tool, and an older short list is widened', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
  try {
    const file = path.join(home, '.gemini', 'config', 'mcp_config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { agentdesk_windows: { command: 'node', args: ['mcp.js'], enabledTools: ['windows_stat_file'] }, other: { command: 'x' } } }));
    providerSettings({ bin: process.execPath, template: { prompt: 'arg', output: 'jsonl', session: 'field', args: ['-p', '{prompt}'], outputField: 'result.response', sessionField: 'result.conversation_id' } }, 'antigravity', home);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const enabled = saved.mcpServers.agentdesk_windows.enabledTools;
    for (const name of toolNames) assert.ok(enabled.includes(name), name);
    assert.ok(enabled.includes('local_shell_run'));
    assert.deepEqual(saved.mcpServers.other, { command: 'x' });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
