const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const catalogue = require('../orchestrator/client-release');
const { createUpdateSource } = require('../update-source');
const { createUpdateManager, errorCategory } = require('../updates');
const { createUpdateGate, countProbe } = require('../update-gate');
const ui = require('../src/updates-ui');

const temp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-upd-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const until = async (check, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (check()) return; await new Promise((r) => setTimeout(r, 5)); } throw new Error('timed out: ' + check); };
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const BYTES = crypto.randomBytes(700_000);
const asset = (version, platform, data = BYTES) => ({ name: catalogue.fileName(version, platform), size: data.length, digest: 'sha256:' + sha(data) });
const published = (version, extra = {}) => ({ tag_name: 'lite-v' + version, body: '- 新功能', draft: false, prerelease: false,
  assets: Object.keys(catalogue.PLATFORMS).map((platform) => asset(version, platform)), ...extra });
const release = (version = '0.3.0', data = BYTES, from = 'github') => ({ version, notes: '', from, file: { name: catalogue.fileName(version, 'win-setup'), size: data.length, sha256: sha(data) } });

test('a release: the highest published Lite version, never the full app, a draft or an unverifiable file', () => {
  const list = [published('0.2.9'), { ...published('0.0.0'), tag_name: 'v0.11.4' }, published('0.10.0'), published('0.11.0', { draft: true }), published('0.12.0', { prerelease: true })];
  assert.equal(catalogue.pickRelease(list, 'win-setup').version, '0.10.0');
  assert.equal(catalogue.pickRelease([list[1]], 'win-setup'), null);
  assert.throws(() => catalogue.pickRelease([published('1.0.0', { assets: [{ ...asset('1.0.0', 'win-setup'), digest: null }] })], 'win-setup'), /invalid_release/);
  assert.throws(() => catalogue.checkRelease({ version: '1.0.0', file: { name: '..\\evil.exe', size: 5, sha256: 'a'.repeat(64) } }, 'win-setup'), /invalid_release/);
});

const fakeGithub = (list, data = BYTES) => async (url, { headers = {} } = {}) => {
  if (url === catalogue.RELEASES) return Response.json(list);
  const from = Number(/bytes=(\d+)-/.exec(headers.range || '')?.[1] || 0);
  return new Response(data.subarray(from), { status: from ? 206 : 200 });
};
// The server's side as agentdesk-cli.js runs it: the same words, the same exit codes.
const server = (root, seen = []) => (words) => {
  seen.push(words);
  return spawn(process.execPath, ['-e', 'require(process.argv[1]).serve(process.argv[2], { root: process.argv[3] }).catch((e) => { console.error(e.message); process.exitCode = 2; })',
    require.resolve('../orchestrator/client-release'), words.join(' '), root]);
};

test('the server copy is filled from GitHub, checked, and keeps the version before', async (t) => {
  const root = path.join(temp(t), 'copy');
  const log = () => {};
  await catalogue.mirror(root, ['win-setup'], { get: fakeGithub([published('0.3.0')]), log });
  await catalogue.mirror(root, ['win-setup'], { get: fakeGithub([published('0.4.0')]), log });
  await catalogue.mirror(root, ['win-setup'], { get: fakeGithub([published('0.4.0')]), log });
  assert.equal(fs.readdirSync(root).length, 3);
  await catalogue.mirror(root, ['win-setup'], { get: fakeGithub([published('0.5.0')]), log });
  assert.deepEqual(fs.readdirSync(root).sort(), ['AgentDesk-Lite-0.4.0-setup.exe', 'AgentDesk-Lite-0.5.0-setup.exe', 'latest.json']);
  await assert.rejects(catalogue.mirror(root, ['win-setup'], { get: fakeGithub([published('0.6.0')], crypto.randomBytes(50)), log }), /checksum/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'latest.json'))).version, '0.5.0');
  await catalogue.mirror(root, ['win-setup'], { get: fakeGithub([published('0.4.0')]), log });
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'latest.json'))).version, '0.5.0');
});

test('the server first: found, downloaded and continued over the existing connection, GitHub untouched', async (t) => {
  const dir = temp(t);
  await catalogue.mirror(path.join(dir, 'copy'), ['win-setup'], { get: fakeGithub([published('0.3.0')]), log: () => {} });
  const seen = [];
  const source = createUpdateSource({ platform: 'win-setup', cacheDir: path.join(dir, 'cache'), openRemote: server(path.join(dir, 'copy'), seen), get: () => assert.fail('asked GitHub'), pause: () => 1 });
  const found = await source.latest();
  assert.equal(found.version + found.from, '0.3.0server');
  fs.mkdirSync(path.join(dir, 'cache'));
  fs.writeFileSync(path.join(dir, 'cache', found.file.name + '.part'), BYTES.subarray(0, 300_000));
  const steps = [];
  const file = await source.download(found, { onProgress: (p) => steps.push(p.transferred) });
  assert.deepEqual(fs.readFileSync(file), BYTES);
  assert.equal(seen.at(-1)[3], '300000');
  assert.equal(steps.at(-1), BYTES.length);
});

test('requests to the server cannot leave its folder', async () => {
  for (const words of ['client-update-file 0.3.0 ../../etc/passwd 0', 'client-update-file 0.3.0 AgentDesk-Lite-0.4.0-setup.exe 0', 'client-update-file 0.3.0 latest.json 0', 'client-update other', 'client-update-file 0.3.0 AgentDesk-Lite-0.3.0-setup.exe -5']) {
    await assert.rejects(catalogue.serve(words, { root: '/nonexistent' }), /update_request_invalid/);
  }
});

test('GitHub when the server has no copy, is too old or not set up', async (t) => {
  const dir = temp(t);
  for (const openRemote of [server(path.join(dir, 'none')), () => null, () => spawn(process.execPath, ['-e', 'console.error("not_available");process.exit(2)']),
    () => spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'])]) {
    const source = createUpdateSource({ platform: 'mac-arm64', cacheDir: path.join(dir, 'cache'), openRemote, get: fakeGithub([published('0.3.0')]), askTimeout: 1500 });
    assert.equal((await source.latest()).from, 'github');
  }
});

test('a broken line continues, a wrong file is thrown away, a cancelled download stops', async (t) => {
  const dir = temp(t);
  let calls = 0;
  const flaky = async (url, { headers = {} } = {}) => {
    calls += 1;
    const from = Number(/bytes=(\d+)-/.exec(headers.range || '')?.[1] || 0);
    return new Response(BYTES.subarray(from, from + 200_000), { status: from ? 206 : 200 });
  };
  const make = (get) => createUpdateSource({ platform: 'win-setup', cacheDir: path.join(dir, 'cache'), get, pause: () => 1 });
  assert.deepEqual(fs.readFileSync(await make(flaky).download(release())), BYTES);
  assert.equal(calls, 4);
  const other = crypto.randomBytes(BYTES.length);
  await assert.rejects(make(fakeGithub([], other)).download(release('0.4.0')), /checksum/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'cache')), []);
  let failures = 0;
  await assert.rejects(make(async () => { failures += 1; throw new TypeError('fetch failed'); }).download(release('0.4.0')), /fetch failed/);
  assert.equal(failures, 5);
  const abort = new AbortController();
  const endless = async (_url, { signal }) => new Response(new ReadableStream({ start(c) { c.enqueue(BYTES.subarray(0, 1000)); signal.addEventListener('abort', () => c.error(signal.reason)); } }));
  const running = make(endless).download(release('0.4.0'), { onProgress: () => abort.abort(), signal: abort.signal });
  await assert.rejects(running, { name: 'AbortError' });
});

function manager(t, { version = '0.2.0', busy = () => 0, latest, ...extra } = {}) {
  const dir = temp(t);
  const states = []; const installed = []; let quits = 0; let stored = {};
  const gate = createUpdateGate();
  gate.register('CLI', countProbe(busy, 'CLI 单聊正在执行'));
  const file = path.join(dir, 'setup.exe');
  const source = { latest: latest || (async () => release()), download: async (_r, { onProgress }) => { onProgress({ transferred: 5, total: 10 }); fs.writeFileSync(file, BYTES); return file; },
    verified: async () => true, clear() {}, ...extra.source };
  const updates = createUpdateManager({ app: { isPackaged: true, getVersion: () => version, quit: () => { quits += 1; } }, gate,
    runInstaller: async (path_, target) => { installed.push([path_, target]); }, stateStore: { read: () => stored, write: (value) => { stored = value; } },
    onState: (state) => states.push(state), installTimeout: 20, ...extra, source });
  return { updates, states, installed, gate, file, quits: () => quits, stored: () => stored, store: (value) => { stored = value; } };
}

test('found → downloaded by itself → ready; installing needs the click', async (t) => {
  const m = manager(t);
  await m.updates.check();
  await until(() => m.updates.state.status === 'ready');
  assert.deepEqual(m.states.map((s) => s.status).filter((s, i, all) => s !== all[i - 1]), ['checking', 'available', 'downloading', 'ready']);
  assert.equal(m.installed.length, 0);
  await m.updates.install();
  assert.deepEqual(m.installed, [[m.file, '0.3.0']]);
  assert.equal(m.quits(), 1);
  // The app did not quit in this test: that ends as a failure, with the gate open again.
  assert.equal(m.updates.state.status, 'install_failed');
  assert.equal(m.gate.locked, false);
});

test('no automatic download when switched off, and nothing for the same or an older version', async (t) => {
  const off = manager(t, { settings: { autoDownload: false } });
  await off.updates.check();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(off.updates.state.status, 'available');
  for (const version of ['0.3.0', '0.4.0']) {
    const m = manager(t, { version });
    assert.equal((await m.updates.check()).status, 'current');
  }
});

test('never installed while a CLI works, after being withdrawn, when changed on disk, or unconfirmed', async (t) => {
  let count = 1;
  const busy = manager(t, { busy: () => count });
  await busy.updates.check(); await until(() => busy.updates.state.status === 'ready');
  assert.equal((await busy.updates.install()).error, 'tasks_running');
  assert.equal(busy.updates.state.status, 'deferred_busy');
  count = 0;
  await busy.updates.install();
  assert.equal(busy.installed.length, 1);

  for (const [change, error] of [[async () => null, 'update_withdrawn'], [async () => { throw new Error('timeout'); }, 'update_unconfirmed'], [async () => release('0.4.0'), 'update_superseded']]) {
    let ask = async () => release();
    const m = manager(t, { latest: () => ask() });
    await m.updates.check(); await until(() => m.updates.state.status === 'ready');
    ask = change;
    assert.equal((await m.updates.install()).error, error);
    assert.equal(m.installed.length, 0);
  }
  const changed = manager(t, { source: { verified: async () => false } });
  await changed.updates.check(); await until(() => changed.updates.state.status === 'ready');
  assert.equal((await changed.updates.install()).error, 'install_failed');
  assert.equal(changed.installed.length, 0);
  assert.equal(changed.gate.locked, false);
  const portable = manager(t, { manualInstall: true });
  await portable.updates.check(); await until(() => portable.updates.state.status === 'ready');
  assert.equal((await portable.updates.install()).error, 'manual_install_required');
});

test('a failed check or download is tried again within the hour; a good one only the next day', async (t) => {
  let clock = 1e9; let pending; let asked = 0; let fail = true; let cleared = 0;
  const timers = { setTimeout: (run, ms) => { pending = [run, ms]; return { unref() {} }; }, clearTimeout() {}, setInterval, clearInterval };
  const m = manager(t, { version: '0.3.0', timers, now: () => clock, source: { clear: () => { cleared += 1; } }, latest: async () => { asked += 1; if (fail) throw new TypeError('fetch failed'); return release(); } });
  m.updates.start();
  const tick = async () => { const [run, ms] = pending; clock += ms; await run(); };
  await tick(); await tick();
  assert.equal(asked, 2);
  fail = false;
  await tick();
  assert.equal(m.updates.state.status, 'current');
  assert.equal(cleared, 1);
  for (let i = 0; i < 47; i++) await tick();
  assert.equal(asked, 3);
  await tick();
  assert.equal(asked, 4);
});

test('a version put off stays put off when a check fails', async (t) => {
  let ask = async () => release();
  const m = manager(t, { latest: () => ask() });
  await m.updates.check(); await until(() => m.updates.state.status === 'ready');
  m.updates.later();
  ask = async () => { throw new TypeError('fetch failed'); };
  await m.updates.check();
  assert.equal(m.updates.state.deferred, true);
});

test('after the restart it says whether the update took', (t) => {
  for (const [version, status] of [['0.3.0', 'updated'], ['0.2.0', 'install_failed']]) {
    const m = manager(t, { version });
    m.store({ pending: { from: '0.2.0', target: '0.3.0' } });
    m.updates.verifyPreviousInstall();
    assert.equal(m.updates.state.status, status);
    assert.deepEqual(m.stored(), {});
  }
});

test('the notice: from the moment a version is found until it is installed or put off', async (t) => {
  assert.match(ui.bannerText({ status: 'available', targetVersion: '0.3.0' }), /有新版本 0\.3\.0/);
  assert.match(ui.bannerText({ status: 'ready', targetVersion: '0.3.0' }), /已下载，点此更新/);
  assert.equal(ui.bannerText({ status: 'ready', targetVersion: '0.3.0', deferred: true }), '');
  for (const status of ['idle', 'checking', 'current', 'disabled']) assert.equal(ui.bannerText({ status }), '');
  assert.equal(ui.buttonsFor({ status: 'deferred_busy' }).install, false);
  const m = manager(t);
  await m.updates.check(); await until(() => m.updates.state.status === 'ready');
  m.updates.later();
  await m.updates.check();
  assert.equal(ui.bannerText(m.updates.state), '');
});

test('errors reach the window as categories, without addresses', () => {
  assert.equal(errorCategory(new TypeError('fetch failed')), 'network');
  assert.equal(errorCategory(new Error('checksum_mismatch')), 'checksum_mismatch');
  assert.equal(errorCategory(Object.assign(new Error('x'), { code: 'ENOSPC' })), 'disk');
});

test('everything the update needs is packaged', () => {
  const root = path.join(__dirname, '..');
  const { files } = require('../package.json').build;
  for (const file of ['updates.js', 'update-gate.js', 'update-source.js', 'mac-self-update.js', 'scripts/changelog-notes.js', 'CHANGELOG.md', 'orchestrator/client-release.js']) {
    assert.ok(files.includes(file) && fs.existsSync(path.join(root, file)), file);
  }
  const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
  for (const [, id] of fs.readFileSync(path.join(root, 'src/updates-ui.js'), 'utf8').matchAll(/\$\('(updates\w+)'\)/g)) {
    assert.ok(html.includes(`id="${id}"`) || id === 'updatesBanner', id);
  }
});
