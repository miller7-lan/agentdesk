'use strict';
// The loopback feed: electron-updater only speaks HTTP(S), while the update files live on VPS2 and reach this
// computer only through the existing SSH control channel (client_update_read). This small server listens on
// 127.0.0.1, under a random path and Basic-auth credentials, serves exactly the files the validated manifest lists,
// and turns each HTTP request (including single Range requests, which differential download uses) into reads over
// the control channel. It does not compute or apply any patch itself: block maps, differential download, full
// download fallback and sha512 checks all stay in electron-updater.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, timingSafeEqual, createHash } = require('node:crypto');
const { latestYaml, feedFileName } = require('./orchestrator/update-manifest');

// Bounded by the control channel: one frame is at most MAX_FRAME (192 KiB, orchestrator/transport.js) and carries
// the chunk base64-encoded, so 128 KiB of raw bytes (about 171 KiB encoded) is the largest safe read.
const READ_CHUNK = 128 * 1024;

function parseRange(header, size) {
  if (header === undefined) return { full: true };
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return { multiple: String(header).includes(',') };
  let start;
  let end;
  if (match[1] === '') {
    if (match[2] === '') return { invalid: true };
    const suffix = Number(match[2]);
    if (!suffix) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return { invalid: true };
  return { start, end };
}

// read(name, offset, length) → Buffer of exactly min(length, size - offset) bytes, from VPS2.
// Reads in flight at once. Each read is a round trip over SSH (often through the VPS1 jump host), so one at a time
// leaves the line idle most of the time; a few in flight keep it busy without flooding the control channel.
// 8 reads in flight: on a slow, high-latency line (a home connection in China to VPS2) 4 left the line idle
// between round trips; each read is at most 128 KiB, so 8 stay well within the Bridge's per-request timeout.
const PARALLEL_READS = 8;

function createLoopbackFeed({ manifest, read, chunk = READ_CHUNK, parallel = PARALLEL_READS, now = () => new Date() }) {
  const token = randomBytes(16).toString('hex');
  const user = 'agentdesk';
  const password = randomBytes(24).toString('base64url');
  const expected = Buffer.from('Basic ' + Buffer.from(user + ':' + password).toString('base64'));
  const yaml = latestYaml(manifest, now().toISOString());
  const yamlName = feedFileName(manifest.platform);
  const files = new Map([...manifest.files, ...manifest.previousBlockmaps].map((entry) => [entry.name, entry]));
  const stats = { requests: 0, rangeRequests: 0, multiRangeRequests: 0, bytesFromServer: 0, perFile: {} };
  const sockets = new Set();

  async function stream(response, entry, start, end) {
    let offset = start;
    let next = start;
    const ahead = [];
    // Keep up to `parallel` reads running ahead of what has been written; bytes still go out strictly in order.
    const fill = () => {
      while (ahead.length < parallel && next <= end) {
        const length = Math.min(chunk, end - next + 1);
        const pending = read(entry.name, next, length).then(bytes => ({ bytes, length }));
        pending.catch(() => {});
        ahead.push(pending);
        next += length;
      }
    };
    while (offset <= end) {
      fill();
      const { bytes, length } = await ahead.shift();
      if (!Buffer.isBuffer(bytes) || bytes.length !== length) throw new Error('update_read_short');
      stats.bytesFromServer += bytes.length;
      stats.perFile[entry.name] = (stats.perFile[entry.name] || 0) + bytes.length;
      offset += bytes.length;
      // Each wait removes its own listeners, so a long download does not pile them up on the response.
      if (!response.write(bytes)) await new Promise((resolve, reject) => {
        const drained = () => { response.off('close', closed); resolve(); };
        const closed = () => { response.off('drain', drained); reject(new Error('update_client_closed')); };
        response.once('drain', drained);
        response.once('close', closed);
      });
    }
  }

  const server = http.createServer((request, response) => {
    stats.requests++;
    const deny = (code) => { response.writeHead(code, { 'Content-Length': 0 }); response.end(); };
    const auth = Buffer.from(String(request.headers.authorization || ''));
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return deny(401);
    if (!['GET', 'HEAD'].includes(request.method)) return deny(405);
    const prefix = '/' + token + '/';
    const url = String(request.url || '').split('?')[0];
    if (!url.startsWith(prefix)) return deny(404);
    const name = decodeURIComponent(url.slice(prefix.length));
    if (name === yamlName) {
      response.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8', 'Content-Length': Buffer.byteLength(yaml), 'Cache-Control': 'no-store' });
      return response.end(request.method === 'HEAD' ? undefined : yaml);
    }
    const entry = files.get(name);
    if (!entry) return deny(404);
    const range = parseRange(request.headers.range, entry.size);
    if (range.invalid) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + entry.size, 'Content-Length': 0 });
      return response.end();
    }
    let start = 0;
    let end = entry.size - 1;
    let status = 200;
    const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    if (range.multiple) {
      // Multipart byte ranges are not served: the updater is configured for one range per request, and a 200 with
      // the whole file makes it fall back to a full download rather than mis-assemble anything.
      stats.multiRangeRequests++;
    } else if (!range.full) {
      ({ start, end } = range);
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${entry.size}`;
      stats.rangeRequests++;
    }
    headers['Content-Length'] = end - start + 1;
    response.writeHead(status, headers);
    if (request.method === 'HEAD') return response.end();
    stream(response, entry, start, end).then(() => response.end(), () => response.destroy());
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });

  return {
    stats,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address();
          resolve({ url: `http://127.0.0.1:${port}/${token}/`, headers: { Authorization: expected.toString() } });
        });
      });
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// Resumable downloads (0.11.4): every chunk read from VPS2 is also kept on this computer, so a download that broke
// off (a dropped line, the app closed, the computer asleep) continues where it stopped instead of starting over —
// on Windows and macOS alike, since both read through this feed. The cache sits under the updater's own folder:
// one folder per file, named by the file's sha512 from the validated manifest, holding the bytes at their offsets
// and an append-only index with one line per finished chunk ("<index> <sha256 of the chunk>"). A chunk is only
// listed after its bytes are written, and its hash is checked again when it is served, so a torn write or a damaged
// file is simply read again from VPS2. electron-updater still checks the whole file's sha512 at the end.
const cacheKey = (sha512) => createHash('sha256').update(String(sha512)).digest('hex').slice(0, 32);

function chunkCache({ dir, files, read, chunk = READ_CHUNK }) {
  const entries = new Map(files.map((entry) => [entry.name, entry]));
  const opened = new Map();
  const stats = { fromCache: 0, fromServer: 0 };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Folders of files this manifest no longer lists (an older version, a replaced build) are removed.
  const keep = new Set(files.map((entry) => cacheKey(entry.sha512)));
  for (const name of fs.readdirSync(dir)) {
    if (/^[0-9a-f]{32}$/.test(name) && !keep.has(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  function open(entry) {
    if (opened.has(entry.name)) return opened.get(entry.name);
    const folder = path.join(dir, cacheKey(entry.sha512));
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const data = path.join(folder, 'data');
    const index = path.join(folder, 'chunks');
    const have = new Map();
    try {
      for (const line of fs.readFileSync(index, 'utf8').split('\n')) {
        const [i, hash] = line.trim().split(' ');
        if (/^\d+$/.test(i) && /^[0-9a-f]{64}$/.test(hash || '')) have.set(Number(i), hash);
      }
    } catch {}
    const fd = fs.openSync(data, fs.existsSync(data) ? 'r+' : 'w+', 0o600);
    const state = { fd, index, have, pending: new Map() };
    opened.set(entry.name, state);
    return state;
  }
  async function piece(entry, state, i) {
    const start = i * chunk;
    const length = Math.min(chunk, entry.size - start);
    const known = state.have.get(i);
    if (known) {
      const bytes = Buffer.alloc(length);
      const got = fs.readSync(state.fd, bytes, 0, length, start);
      if (got === length && createHash('sha256').update(bytes).digest('hex') === known) { stats.fromCache += length; return bytes; }
      state.have.delete(i);
    }
    // Two requests for the same chunk at once (a range request overlapping the full download) share one read.
    if (state.pending.has(i)) return state.pending.get(i);
    const job = (async () => {
      const bytes = await read(entry.name, start, length);
      if (!Buffer.isBuffer(bytes) || bytes.length !== length) throw new Error('update_read_short');
      stats.fromServer += length;
      try {
        fs.writeSync(state.fd, bytes, 0, length, start);
        const hash = createHash('sha256').update(bytes).digest('hex');
        fs.appendFileSync(state.index, i + ' ' + hash + '\n', { mode: 0o600 });
        state.have.set(i, hash);
      } catch {}   // a full disk only costs the resume, not the download
      return bytes;
    })();
    state.pending.set(i, job);
    try { return await job; } finally { state.pending.delete(i); }
  }
  const cached = async (name, offset, length) => {
    const entry = entries.get(name);
    if (!entry) return read(name, offset, length);
    const state = open(entry);
    const end = Math.min(offset + length, entry.size);
    const parts = [];
    for (let i = Math.floor(offset / chunk); i * chunk < end; i++) {
      const bytes = await piece(entry, state, i);
      const from = Math.max(offset, i * chunk) - i * chunk;
      const to = Math.min(end, i * chunk + bytes.length) - i * chunk;
      parts.push(bytes.subarray(from, to));
    }
    return Buffer.concat(parts);
  };
  cached.stats = stats;
  cached.close = () => { for (const state of opened.values()) { try { fs.closeSync(state.fd); } catch {} } opened.clear(); };
  // How much of each file is already here, for the progress shown before a resumed download starts.
  cached.progress = (name) => {
    const entry = entries.get(name);
    if (!entry) return 0;
    const state = open(entry);
    let bytes = 0;
    for (const i of state.have.keys()) bytes += Math.min(chunk, entry.size - i * chunk);
    return Math.min(bytes, entry.size);
  };
  return cached;
}

// The cache is no longer needed once the update is installed (or nothing is offered): remove it all.
function clearChunkCache(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// The feed URL handed to electron-updater: only the address this process generated for itself.
function loopbackFeedUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && /^\/[0-9a-f]{32}\/$/.test(url.pathname) &&
      !url.username && !url.password && !url.search && !url.hash ? url.href : null;
  } catch { return null; }
}

// Reads one file range from VPS2 through the control channel, chunk by chunk, checking every reply.
// A refused request (wrong file, version no longer offered, changed file) fails at once; anything else (a slow or
// dropped line, the Bridge reconnecting) is retried: at least `attempts` times, and for as long as `retryFor` since the
// first failure. The Bridge can lose both of its lines to VPS2 for several seconds while it reconnects (seen on
// Windows: about 7 s of bridge_offline); five quick retries gave up inside that gap and the whole download failed.
const FINAL_READ_ERRORS = /invalid_update|update_version_not_offered|update_file_changed|unsupported_operation|无权操作主控线路/;

function controlChannelReader(control, { version, platform, arch, chunk = READ_CHUNK, attempts = 5, backoff = 1000,
  maxBackoff = 5000, retryFor = 120000, now = Date.now } = {}) {
  const ask = async (request) => {
    let firstFailure;
    for (let attempt = 1; ; attempt++) {
      let reply;
      try { reply = await control(request); } catch (error) { reply = { ok: false, error: error.message }; }
      if (reply?.ok) return reply;
      const message = reply?.error || 'update_read_failed';
      firstFailure ??= now();
      if (FINAL_READ_ERRORS.test(message) || (attempt >= attempts && now() - firstFailure >= retryFor)) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, Math.min(maxBackoff, backoff * attempt)));
    }
  };
  return async (name, offset, length) => {
    const parts = [];
    let position = offset;
    const end = offset + length;
    while (position < end) {
      const want = Math.min(chunk, end - position);
      const reply = await ask({ operation: 'client_update_read', update: { platform, arch, version, file: name, offset: position, length: want } });
      const value = reply.value || {};
      const data = Buffer.from(typeof value.data === 'string' ? value.data : '', 'base64');
      if (value.file !== name || value.offset !== position || !data.length || data.length > want) throw new Error('invalid_update_chunk');
      parts.push(data);
      position += data.length;
    }
    return Buffer.concat(parts);
  };
}

module.exports = { createLoopbackFeed, loopbackFeedUrl, controlChannelReader, chunkCache, clearChunkCache, parseRange, READ_CHUNK, PARALLEL_READS };
