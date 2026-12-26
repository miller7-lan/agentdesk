// AgentDesk Lite releases: what one is, where it is published (GitHub Releases, tags lite-vX.Y.Z), and the optional
// copy a server keeps for its own computers (<state>/lite-updates), for places where GitHub is slow or blocked.
//   client-update <platform>                       one JSON line: { version, notes, file: { name, size, sha256 } } or null
//   client-update-file <version> <name> <offset>   the file's bytes from offset on
// Both only read. The copy is filled by: node client-release.js mirror <folder> [platform …] (a timer or by hand).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const REPO = 'miller7-lan/agentdesk';
const RELEASES = `https://api.github.com/repos/${REPO}/releases?per_page=30`;
const HEADERS = { 'user-agent': 'AgentDesk-Lite', accept: 'application/vnd.github+json' };
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const MAX_SIZE = 600 * 1024 * 1024;
const PLATFORMS = { 'win-setup': 'setup.exe', 'win-portable': 'portable.exe', 'mac-arm64': 'mac-arm64.zip', 'mac-x64': 'mac-x64.zip' };
const fileName = (version, platform) => `AgentDesk-Lite-${version}-${PLATFORMS[platform]}`;

function compareVersions(a, b) {
  const [x, y] = [a, b].map((value) => String(value).split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

// Everything the app acts on is checked here, whichever side it came from. null = there is no release.
function checkRelease(value, platform) {
  if (value === null) return null;
  const file = value?.file;
  if (!VERSION.test(value?.version || '') || !Object.hasOwn(PLATFORMS, platform) || file?.name !== fileName(value.version, platform) ||
    !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_SIZE || !/^[0-9a-f]{64}$/.test(file.sha256 || '')) throw new Error('invalid_release');
  return { version: value.version, notes: String(value.notes || '').slice(0, 4000), file: { name: file.name, size: file.size, sha256: file.sha256 } };
}

// The newest published Lite release (the repository also holds the full app's, which must never be offered here).
function pickRelease(releases, platform) {
  const found = (Array.isArray(releases) ? releases : [])
    .filter((item) => !item.draft && !item.prerelease && /^lite-v/.test(item.tag_name || '') && VERSION.test(item.tag_name.slice(6)))
    .sort((a, b) => compareVersions(b.tag_name.slice(6), a.tag_name.slice(6)))[0];
  if (!found) return null;
  const version = found.tag_name.slice(6);
  const asset = found.assets?.find((item) => item.name === fileName(version, platform));
  return checkRelease({ version, notes: found.body, file: { name: asset?.name, size: asset?.size, sha256: String(asset?.digest || '').replace(/^sha256:/, '') } }, platform);
}
const downloadUrl = (release) => `https://github.com/${REPO}/releases/download/lite-v${release.version}/${release.file.name}`;

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

// ---- the server's side ----
async function serve(original, { root, output = process.stdout }) {
  const words = original.split(' ');
  if (words[0] === 'client-update' && words.length === 2 && Object.hasOwn(PLATFORMS, words[1])) {
    let latest = null;
    // No copy kept here is not "no new version": the app then asks GitHub.
    try { latest = JSON.parse(fs.readFileSync(path.join(root, 'latest.json'), 'utf8')); } catch { throw new Error('no_updates_here'); }
    const file = latest.files?.[words[1]];
    if (!file) throw new Error('no_updates_here');
    output.write(JSON.stringify(checkRelease({ version: latest.version, notes: latest.notes, file }, words[1])) + '\n');
    return;
  }
  const [command, version, name, offset] = words;
  const start = Number(offset);
  if (command !== 'client-update-file' || words.length !== 4 || !VERSION.test(version) || !/^\d{1,12}$/.test(offset) ||
    !Object.keys(PLATFORMS).some((platform) => name === fileName(version, platform))) throw new Error('update_request_invalid');
  const file = path.join(root, name);
  if (start > fs.statSync(file).size) throw new Error('update_request_invalid');
  await pipeline(fs.createReadStream(file, { start }), output, { end: false });
}

async function mirror(root, platforms, { get = fetch, log = console.log } = {}) {
  const reply = await get(RELEASES, { headers: HEADERS, signal: AbortSignal.timeout(30_000) });
  if (!reply.ok) throw new Error('github_' + reply.status);
  const releases = await reply.json();
  const wanted = platforms.map((platform) => [platform, pickRelease(releases, platform)]);
  if (wanted.some(([, release]) => !release)) { log('no release'); return; }
  const { version, notes } = wanted[0][1];
  let before = null;
  try { before = JSON.parse(fs.readFileSync(path.join(root, 'latest.json'), 'utf8')); } catch {}
  if (before && compareVersions(version, before.version) < 0) { log('older than the copy, kept ' + before.version); return; }
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  for (const [, release] of wanted) {
    const target = path.join(root, release.file.name);
    if (fs.existsSync(target) && fs.statSync(target).size === release.file.size && await hashFile(target) === release.file.sha256) continue;
    const temp = target + '.tmp';
    const download = await get(downloadUrl(release), { headers: { 'user-agent': HEADERS['user-agent'] }, signal: AbortSignal.timeout(20 * 60_000) });
    if (!download.ok) throw new Error('github_' + download.status);
    await pipeline(Readable.fromWeb(download.body), fs.createWriteStream(temp, { mode: 0o644 }));
    if (await hashFile(temp) !== release.file.sha256) { fs.unlinkSync(temp); throw new Error('checksum_mismatch'); }
    fs.renameSync(temp, target);
    log('downloaded ' + release.file.name);
  }
  // Offered only once every file is there and checked.
  const latest = path.join(root, 'latest.json');
  fs.writeFileSync(latest + '.tmp', JSON.stringify({ version, notes, files: Object.fromEntries(wanted.map(([platform, release]) => [platform, release.file])) }, null, 1) + '\n', { mode: 0o644 });
  fs.renameSync(latest + '.tmp', latest);
  // The version before stays, for a computer still downloading it.
  const keep = new Set([version, before?.version === version ? before.previous : before?.version].filter(Boolean));
  for (const name of fs.readdirSync(root)) {
    const found = /^AgentDesk-Lite-(\d+\.\d+\.\d+)-[a-z0-9.-]+(\.tmp)?$/.exec(name);
    if (found && !keep.has(found[1])) fs.unlinkSync(path.join(root, name));
  }
  const previous = [...keep].find((item) => item !== version);
  if (previous) {
    fs.writeFileSync(latest + '.tmp', JSON.stringify({ ...JSON.parse(fs.readFileSync(latest, 'utf8')), previous }, null, 1) + '\n', { mode: 0o644 });
    fs.renameSync(latest + '.tmp', latest);
  }
  log('offering ' + version);
}

module.exports = { serve, mirror, pickRelease, checkRelease, compareVersions, downloadUrl, hashFile, fileName, RELEASES, HEADERS, PLATFORMS };

if (require.main === module) {
  const [command, root, ...platforms] = process.argv.slice(2);
  if (command !== 'mirror' || !path.isAbsolute(root || '') || platforms.some((item) => !Object.hasOwn(PLATFORMS, item))) {
    console.error('usage: node client-release.js mirror <folder> [' + Object.keys(PLATFORMS).join(' ') + ']');
    process.exit(2);
  }
  mirror(root, platforms.length ? platforms : Object.keys(PLATFORMS)).catch((error) => { console.error(error.message); process.exit(1); });
}
