// macOS: install a downloaded update without Squirrel (0.8.6). The Mac build carries AgentDesk's own self-signed
// certificate, which Squirrel.Mac does not accept, so updates used to wait for the person to replace the app by hand.
// After the update manager has verified the zip (sha512, size) and closed the task gate, this starts a detached helper
// that waits for AgentDesk to quit, unpacks the zip, checks the new bundle's signature is intact, keeps the old app
// as ~/AgentDesk-backups/AgentDesk-<old version>.app (only the latest backup), swaps the bundle in place, clears the
// download quarantine and opens the new version. Any failure reopens the old app untouched.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = `
set -u
pid="$1"; zip="$2"; app="$3"; old="$4"; log="$5"
exec >>"$log" 2>&1
echo "$(date '+%F %T') replace $app from $zip"
i=0; while kill -0 "$pid" 2>/dev/null; do sleep 0.5; i=$((i+1)); [ $i -gt 240 ] && { echo "app did not quit"; exit 1; }; done
fail() { echo "failed: $1"; [ -d "$app" ] || { [ -d "$backup" ] && mv "$backup" "$app"; }; rm -rf "$tmp"; open "$app"; exit 1; }
tmp=$(mktemp -d "\${TMPDIR:-/tmp}/agentdesk-update.XXXXXX") || exit 1
backup=""
ditto -x -k "$zip" "$tmp" || fail unzip
new=$(find "$tmp" -maxdepth 1 -name '*.app' -type d | head -n 1)
[ -n "$new" ] && [ -x "$new/Contents/MacOS/AgentDesk" ] || fail no_app
codesign --verify --deep "$new" || fail signature
mkdir -p "$HOME/AgentDesk-backups"
rm -rf "$HOME/AgentDesk-backups"/AgentDesk-*.app
backup="$HOME/AgentDesk-backups/AgentDesk-$old.app"
mv "$app" "$backup" || fail move_old
mv "$new" "$app" || fail move_new
xattr -dr com.apple.quarantine "$app" 2>/dev/null
rm -rf "$tmp"
echo "$(date '+%F %T') ok"
open "$app"
`;

// The running bundle: …/AgentDesk.app/Contents/MacOS/AgentDesk → …/AgentDesk.app
function bundlePath(execPath = process.execPath) {
  const app = path.posix.resolve(execPath, '..', '..', '..');
  return app.endsWith('.app') ? app : null;
}

function createMacReplace({ app, logDir, execPath = process.execPath, spawnFn = spawn }) {
  return async function macReplace(zip, version) {
    const bundle = bundlePath(execPath);
    if (!bundle) throw new Error('mac_bundle_unknown');
    if (!zip || !fs.existsSync(zip)) throw new Error('update_file_missing');
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    const log = path.join(logDir || os.tmpdir(), 'mac-update.log');
    const child = spawnFn('/bin/bash', ['-c', SCRIPT, 'agentdesk-update', String(process.pid), zip, bundle, app.getVersion(), log],
      { detached: true, stdio: 'ignore' });
    child.unref?.();
    return { bundle, version };
  };
}

module.exports = { createMacReplace, bundlePath, SCRIPT };
