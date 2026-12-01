const { execFile } = require('node:child_process');
const { tmpdir } = require('node:os');
const { promisify } = require('node:util');

const run = promisify(execFile);
const transient = new Set(['project_snapshot_failed', 'project_sync_failed', 'bridge_offline', 'git_timeout', 'command_timeout']);

// Only the failure code leaves the scheduler. The model selects a built-in action.
async function chooseSnapshotRecovery(adapter, reason, signal) {
  if (!adapter?.bin || !transient.has(reason)) return 'pause';
  const prompt = 'A protected AgentDesk project snapshot failed twice. Failure code: ' + reason +
    '. Choose RECHECK if checking Git and Bridge readiness then retrying the original snapshot could recover. ' +
    'Choose PAUSE if user intervention is required. Return only the selected word.';
  const { stdout } = await run(adapter.bin, ['-p', '--safe-mode', '--strict-mcp-config', '--tools', '',
    '--no-session-persistence', '--output-format', 'text', prompt], {
    cwd: tmpdir(), env: adapter.env, signal, timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 16384,
  });
  if (stdout.trim() === 'RECHECK') return 'recheck';
  if (stdout.trim() === 'PAUSE') return 'pause';
  throw new Error('invalid_snapshot_recovery_decision');
}

module.exports = { chooseSnapshotRecovery, transient };
