// Where AgentDesk Lite gets a new version: first the server it is connected to (over the connection it already has),
// and GitHub Releases when that server keeps no copy or cannot be reached. Nothing listens on this computer and the
// system proxy is not used. Downloads continue where they stopped and count only once size and sha256 match.
const fs = require('node:fs');
const path = require('node:path');
const { checkRelease, pickRelease, downloadUrl, hashFile, RELEASES, HEADERS } = require('./orchestrator/client-release');

const cancelled = () => Object.assign(new Error('cancelled'), { name: 'AbortError' });

// openRemote(words) → a child process (stdout, kill) or null when no server is set up.
function createUpdateSource({ platform, cacheDir, openRemote = () => null, get = fetch, askTimeout = 30_000, stall = 60_000, tries = 5,
  pause = (attempt) => Math.min(15_000, 1000 * 2 ** attempt) }) {
  async function* remoteBytes(words, { signal, quiet }) {
    const child = openRemote(words);
    if (!child) throw new Error('no_server');
    let code;
    let failed;
    const closed = new Promise((resolve) => {
      child.on('error', (error) => { failed = error; resolve(); });
      child.on('close', (value) => { code = value; resolve(); });
    });
    child.stderr?.resume();
    child.stdin?.on?.('error', () => {});
    child.stdin?.end?.();
    const stop = () => { child.stdout.destroy(); try { child.kill(); } catch {} };
    signal?.addEventListener('abort', stop, { once: true });
    let timer;
    let silent = false;
    const watch = () => { clearTimeout(timer); timer = setTimeout(() => { silent = true; stop(); }, quiet); };
    watch();
    try {
      for await (const chunk of child.stdout) { clearTimeout(timer); yield chunk; watch(); }
      await closed;
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      throw silent ? new Error('timeout') : error;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); stop(); }
    if (signal?.aborted) throw cancelled();
    if (silent) throw new Error('timeout');
    if (failed || code !== 0) throw failed || new Error('server_unsupported');
  }

  async function fromServer() {
    let text = '';
    for await (const chunk of remoteBytes(['client-update', platform], { quiet: askTimeout })) {
      text += chunk;
      if (text.length > 64 * 1024) throw new Error('invalid_release');
    }
    return checkRelease(JSON.parse(text), platform);
  }
  async function fromGithub() {
    const reply = await get(RELEASES, { headers: HEADERS, signal: AbortSignal.timeout(askTimeout) });
    if (!reply.ok) throw new Error('network_' + reply.status);
    return pickRelease(await reply.json(), platform);
  }

  async function latest() {
    try { const found = await fromServer(); return found && { ...found, from: 'server' }; } catch {}
    const found = await fromGithub();
    return found && { ...found, from: 'github' };
  }

  async function* githubBytes(release, offset, signal) {
    const quiet = new AbortController();
    let timer;
    const watch = () => { clearTimeout(timer); timer = setTimeout(() => quiet.abort(), stall); };
    watch();
    try {
      const reply = await get(downloadUrl(release), { headers: { 'user-agent': HEADERS['user-agent'], ...(offset && { range: `bytes=${offset}-` }) },
        signal: AbortSignal.any([quiet.signal, ...(signal ? [signal] : [])]) });
      if (reply.status !== (offset ? 206 : 200)) throw new Error('network_' + reply.status);
      for await (const chunk of reply.body) { clearTimeout(timer); yield chunk; watch(); }
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      throw quiet.signal.aborted ? new Error('timeout') : error;
    } finally { clearTimeout(timer); }
  }

  async function verified(file, release) {
    try { return fs.statSync(file).size === release.file.size && await hashFile(file) === release.file.sha256; } catch { return false; }
  }

  async function download(release, { onProgress = () => {}, signal } = {}) {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const target = path.join(cacheDir, release.file.name);
    const part = target + '.part';
    for (const name of fs.readdirSync(cacheDir)) if (![target, part].includes(path.join(cacheDir, name))) fs.rmSync(path.join(cacheDir, name), { recursive: true, force: true });
    if (await verified(target, release)) return target;
    fs.rmSync(target, { force: true });
    const { size } = release.file;
    let done = 0;
    try { done = fs.statSync(part).size; } catch {}
    if (done > size) { fs.rmSync(part, { force: true }); done = 0; }
    let failures = 0;
    while (done < size) {
      if (signal?.aborted) throw cancelled();
      const before = done;
      const out = fs.openSync(part, 'a', 0o600);
      try {
        const bytes = release.from === 'server'
          ? remoteBytes(['client-update-file', release.version, release.file.name, String(done)], { signal, quiet: stall })
          : githubBytes(release, done, signal);
        for await (const chunk of bytes) {
          if (done + chunk.length > size) throw new Error('size_mismatch');
          fs.writeSync(out, chunk);
          done += chunk.length;
          onProgress({ transferred: done, total: size });
        }
        if (done < size) throw new Error('transfer');
      } catch (error) {
        if (error.name === 'AbortError' && signal?.aborted) throw error;
        if (error.message === 'size_mismatch') { fs.closeSync(out); fs.rmSync(part, { force: true }); throw new Error('checksum_mismatch'); }
        // Any progress starts the count again: a slow, unsteady line still gets there.
        failures = done > before ? 1 : failures + 1;
        if (failures >= tries) throw error;
        await new Promise((resolve) => { const timer = setTimeout(resolve, pause(failures)); signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
      } finally { try { fs.closeSync(out); } catch {} }
    }
    if (!await verified(part, release)) { fs.rmSync(part, { force: true }); throw new Error('checksum_mismatch'); }
    fs.renameSync(part, target);
    return target;
  }

  return { latest, download, verified, clear: () => fs.rmSync(cacheDir, { recursive: true, force: true }) };
}

module.exports = { createUpdateSource };
