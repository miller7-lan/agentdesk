const transient = new Set(['project_snapshot_failed', 'project_sync_failed', 'bridge_offline', 'git_timeout', 'command_timeout']);

module.exports = { transient };
