// Updates, as in the full AgentDesk (its states, dialog and restart gate): look for a new version by itself, download it
// in the background unless switched off, and tell the person. Nothing installs on its own: a finished download only
// becomes "ready"; installing needs the click on 「重启并更新」 and a gate that finds no CLI at work, asked twice.
// Lite differs in where files come from (update-source.js; no local port) and starts the installer itself.
const fs = require('node:fs');
const { compareVersions } = require('./orchestrator/client-release');

const FIRST_CHECK = 30_000;
const DAY = 24 * 60 * 60_000;
const TICK = 30 * 60_000;           // a failed check or download is tried again this soon, not a day later
const NETWORK_RECHECK_GAP = 10 * 60_000;
const GATE_WATCH = 30_000;

// Categories only: messages can carry addresses or paths, which never reach logs or the window.
function errorCategory(error) {
  const text = [error?.name, error?.code, error?.message, error?.cause?.code].join(' ');
  if (/AbortError|cancelled/.test(text)) return 'cancelled';
  if (/checksum/.test(text)) return 'checksum_mismatch';
  if (/invalid_release|JSON|SyntaxError/.test(text)) return 'invalid_metadata';
  if (/ENOSPC|EACCES|EPERM|EROFS/.test(text)) return 'disk';
  if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR|fetch failed|network|timeout|TimeoutError|socket/i.test(text)) return 'network';
  if (/transfer|server_unsupported|no_server/.test(text)) return 'transfer';
  return 'failed';
}

// source: update-source.js. runInstaller(file, version) hands over to the installer (or the Mac replacement helper) and
// resolves once that is running; then the app quits. manualInstall: a portable program cannot replace itself.
function createUpdateManager({ app, source, gate, settings = {}, manualInstall = false, runInstaller, prepareForQuit = async () => {},
  abortPrepare = async () => {}, stateStore, reveal = () => {}, logger, onState = () => {}, timers = globalThis, now = Date.now, installTimeout = 60_000 }) {
  const supported = Boolean(app.isPackaged && source);
  let autoDownload = settings.autoDownload !== false;
  let state = { status: supported ? 'idle' : 'disabled', currentVersion: app.getVersion(), autoDownload };
  let release = null;
  let file = null;
  let checking = null;
  let downloading = null;
  let cancel = null;
  let installing = false;
  let lastCheckAt = 0;
  let checkFailed = false;
  let timer = null;
  let watchTimer = null;
  let stopped = false;

  function set(status, fields = {}) {
    state = { currentVersion: app.getVersion(), autoDownload,
      ...(release && !['current', 'disabled', 'checking', 'updated'].includes(status) && { targetVersion: release.version, size: release.file.size,
        ...(release.notes && { notes: release.notes }), manualInstall }), ...fields, status, at: now() };
    try { onState({ ...state }); } catch {}
    return { ...state };
  }
  const audit = (event, fields) => logger?.audit(event, fields);
  const same = (a, b) => Boolean(a && b && a.version === b.version && a.file.sha256 === b.file.sha256);

  function check() {
    if (!supported) return Promise.resolve({ ...state });
    if (downloading || installing) return Promise.resolve({ ...state });
    checking ||= (async () => {
      const previous = state;
      set('checking');
      lastCheckAt = now();
      try {
        const found = await source.latest();
        checkFailed = false;
        if (!found || compareVersions(found.version, app.getVersion()) <= 0) {
          release = null; file = null;
          try { source.clear(); } catch {}                 // e.g. this version was installed by hand meanwhile
          audit('update_check', { status: 'current' });
          return set('current');
        }
        if (file && same(found, release)) return set('ready', previous.deferred ? { deferred: true } : {});
        const known = same(found, release) && previous.deferred;
        release = found; file = null;
        audit('update_check', { status: 'available', version: found.version, route: found.from });
        const result = set('available', known ? { deferred: true } : {});
        if (autoDownload) queueMicrotask(() => { download().catch(() => {}); });
        return result;
      } catch (error) {
        const checkError = errorCategory(error);
        checkFailed = true;
        audit('update_check', { status: 'failed', error: checkError });
        return set(file ? 'ready' : release ? 'available' : 'idle', { checkError, ...(previous.deferred && { deferred: true }) });
      }
    })().finally(() => { checking = null; });
    return checking;
  }

  function download() {
    if (downloading) return downloading;
    if (!supported || !release || !['available', 'download_failed'].includes(state.status)) return Promise.resolve({ ok: false, error: 'nothing_to_download' });
    const target = release;
    const { deferred } = state;
    cancel = new AbortController();
    downloading = (async () => {
      const samples = [];
      let shown = 0;
      const progress = ({ transferred, total }) => {
        const at = now();
        if (at - shown < 500 && transferred < total) return;
        shown = at;
        samples.push([at, transferred]);
        while (samples.length > 20) samples.shift();
        const [first, from] = samples[0];
        const speed = at - first >= 1000 ? Math.round((transferred - from) * 1000 / (at - first)) : null;
        set('downloading', { ...(deferred && { deferred }), progress: { percent: transferred / total * 100, transferred, total,
          bytesPerSecond: speed || null, etaSeconds: speed ? Math.ceil((total - transferred) / speed) : null } });
      };
      set('downloading', { ...(deferred && { deferred }), progress: { percent: 0, transferred: 0, total: target.file.size } });
      audit('update_download', { status: 'started', version: target.version, route: target.from });
      try {
        file = await source.download(target, { onProgress: progress, signal: cancel.signal });
        audit('update_download', { status: 'ok', version: target.version });
        set('ready');
        return { ok: true };
      } catch (error) {
        const category = errorCategory(error);
        audit('update_download', { status: 'failed', version: target.version, error: category });
        if (category === 'cancelled') set('available', { deferred: true });
        else set('download_failed', { error: category });
        return { ok: false, error: category };
      } finally { cancel = null; }
    })().finally(() => { downloading = null; });
    return downloading;
  }

  function stopWatch() { if (watchTimer) timers.clearInterval(watchTimer); watchTimer = null; }
  function later() {
    stopWatch();
    if (state.status === 'downloading') { cancel?.abort(); return { ok: true }; }
    if (!['available', 'ready', 'deferred_busy', 'download_failed', 'install_failed'].includes(state.status)) return { ok: false, error: 'nothing_to_defer' };
    set(state.status === 'deferred_busy' ? 'ready' : state.status, { ...(state.error && { error: state.error }), deferred: true });
    return { ok: true };
  }
  // 「任务结束后提醒我」: only says so, never installs.
  function watchUntilIdle() {
    if (state.status !== 'deferred_busy') return { ok: false };
    stopWatch();
    watchTimer = timers.setInterval(async () => {
      if (state.status !== 'deferred_busy') { stopWatch(); return; }
      const result = await evaluate();
      if (state.status !== 'deferred_busy') return;
      if (result.state === 'idle') { stopWatch(); set('ready', { tasksFinished: true }); } else set('deferred_busy', { gate: result });
    }, GATE_WATCH);
    watchTimer.unref?.();
    return { ok: true };
  }
  const evaluate = () => gate.evaluate().catch(() => ({ state: 'unknown', reasons: ['无法完成任务检查'] }));

  async function install() {
    if (installing) return { ok: false, error: 'already_installing' };
    if (!['ready', 'deferred_busy'].includes(state.status) || !release || !file) return { ok: false, error: 'not_ready' };
    if (manualInstall) return { ok: false, error: 'manual_install_required' };
    installing = true;
    stopWatch();
    let locked = false;
    try {
      // Still the version on offer? One taken back after the download is not installed.
      let current;
      try { current = await source.latest(); } catch (error) {
        set('ready', { gate: { state: 'unknown', reasons: ['无法确认此版本仍然有效，请稍后再试'] }, checkError: errorCategory(error) });
        return { ok: false, error: 'update_unconfirmed' };
      }
      if (!same(current, release)) {
        const newer = current && compareVersions(current.version, release.version) > 0;
        audit('update_install', { status: newer ? 'superseded' : 'withdrawn', version: release.version });
        file = null;
        release = newer ? current : null;
        if (newer) { set('available'); queueMicrotask(() => { if (autoDownload) download().catch(() => {}); }); } else set('current', { withdrawn: true });
        return { ok: false, error: newer ? 'update_superseded' : 'update_withdrawn' };
      }
      const refuse = (result) => {
        set('deferred_busy', { gate: result });
        return { ok: false, error: result.state === 'busy' ? 'tasks_running' : 'task_state_unknown' };
      };
      const first = await evaluate();
      if (first.state !== 'idle') return refuse(first);
      gate.lock(); locked = true;                       // no new CLI or typing from here on
      const second = await evaluate();
      if (second.state !== 'idle') { gate.unlock(); locked = false; return refuse(second); }
      set('installing');
      // The file sat on disk since the download: what runs is what was checked.
      if (!await source.verified(file, release)) { file = null; throw new Error('checksum_mismatch'); }
      stateStore?.write({ pending: { from: app.getVersion(), target: release.version } });
      await prepareForQuit();
      await runInstaller(file, release.version);
      audit('update_install', { status: 'started', version: release.version });
      app.quit();
      await new Promise((resolve) => { timers.setTimeout(resolve, installTimeout); });
      throw new Error('install_did_not_quit');
    } catch (error) {
      const category = errorCategory(error);
      if (locked) gate.unlock();
      await Promise.resolve(abortPrepare()).catch(() => {});
      try { stateStore?.write({}); } catch {}
      audit('update_install', { status: 'failed', version: release?.version, error: category });
      set('install_failed', { error: category });
      return { ok: false, error: 'install_failed' };
    } finally { installing = false; }
  }

  // After the restart: is this the version that was being installed?
  function verifyPreviousInstall() {
    let pending;
    try { pending = stateStore?.read()?.pending; } catch {}
    if (!pending?.target) return null;
    const ok = app.getVersion() === pending.target;
    try { stateStore.write({}); } catch {}
    audit('update_install', { status: ok ? 'installed' : 'not_installed', version: pending.target });
    if (ok) { try { source?.clear(); } catch {} set('updated', { previousVersion: pending.from }); }
    else set('install_failed', { error: 'version_unchanged' });
    return ok;
  }

  function schedule(delay) {
    timer = timers.setTimeout(async () => {
      if (!lastCheckAt || checkFailed || state.status === 'download_failed' || now() - lastCheckAt >= DAY) await check().catch(() => {});
      if (!stopped) schedule(TICK);
    }, delay);
    timer.unref?.();
  }
  return {
    get state() { return { ...state }; },
    start() { if (supported && settings.autoCheck !== false) schedule(FIRST_CHECK); },
    stop() { stopped = true; timers.clearTimeout(timer); stopWatch(); cancel?.abort(); },
    check, download, later, install, watchUntilIdle, verifyPreviousInstall,
    retry: () => state.status === 'download_failed' ? download() : Promise.resolve({ ok: false, error: 'nothing_to_retry' }),
    revealDownload() {
      if (state.status !== 'ready' || !manualInstall || !file || !fs.existsSync(file)) return { ok: false };
      reveal(file);
      return { ok: true };
    },
    setAutoDownload(value) {
      autoDownload = value === true;
      state = { ...state, autoDownload };
      if (autoDownload && state.status === 'available') download().catch(() => {});
      return { ok: true, autoDownload };
    },
    // Back online or awake: look again, at most every 10 minutes.
    networkRestored() {
      if (!supported || settings.autoCheck === false || now() - lastCheckAt < NETWORK_RECHECK_GAP) return null;
      return check();
    },
  };
}

module.exports = { createUpdateManager, errorCategory };
