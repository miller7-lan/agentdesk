// AgentDesk Lite：只保留核心——经 SSH 在服务器上运行官方 CLI（原生 CLI 单聊），以及 CLI 经反向通道（pcbridge）
// 在这台电脑的共用终端里执行命令。没有群聊、主控 Bridge、微信和修复助手，也不内置任何服务器配置：
// 首次打开时由使用者在「连接服务器」里填地址并登录一次（lite-setup.js），结果存在 userData/server.json。
const { app, BrowserWindow, Notification, ipcMain, nativeTheme, dialog, shell, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { createLogger } = require('./logger');
const { AppConfig } = require('./app-config');
const { normalizeSettings } = require('./src/appearance');
const { detectOs, parseBuild, materialFor, isWindows11 } = require('./src/platform');
const setup = require('./lite-setup');

if (!app.requestSingleInstanceLock()) app.quit();
if (process.platform === 'win32') app.setAppUserModelId('local.agentdesk.lite');   // Windows shows notifications only with it

const mac = process.platform === 'darwin';
const platformName = detectOs({ platform: process.platform });
const systemVersion = typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : '';
const windowsBuild = platformName === 'win' ? parseBuild(systemVersion) : 0;
const windowMaterial = materialFor({ os: platformName, build: windowsBuild });
const translucentWindow = windowMaterial === 'vibrancy' || windowMaterial === 'acrylic';
const OVERLAY = {
  dark: { color: '#191c20', symbolColor: '#e5e8ed', height: 49 },
  light: { color: '#f5f7f8', symbolColor: '#222b32', height: 49 },
};
// The Orbit look: the window buttons lie on the same paper as the page.
const ORBIT_OVERLAY = {
  dark: { color: '#1e1e1e', symbolColor: '#e8e8ea', height: 49 },
  light: { color: '#ffffff', symbolColor: '#3a3a3d', height: 49 },
};
let currentSkin = 'orbit';
const overlayFor = (theme) => (currentSkin === 'orbit' ? ORBIT_OVERLAY : OVERLAY)[theme];

let win;
let appConfig;
let configError;
let logger;

const toUi = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); };
const fromMainWindow = (event) => Boolean(win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame);

app.on('second-instance', () => {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

// ---------- 项目（本机文件夹）----------
async function loadAppConfig() {
  appConfig = new AppConfig(path.join(app.getPath('userData'), 'config.json'), { name: mac ? 'Mac 工作区' : '我的项目' });
  try { await appConfig.load(); } catch (error) {
    configError = error.code || error.message;
    appConfig.value = { version: 1, projects: [], activeProject: null };
  }
  // The shared config migration starts with an empty placeholder project (no folder, no server folder); Lite starts
  // with no project instead, so the first thing shown is 「选择文件夹」.
  const placeholder = (project) => project.id === 'live' && !project.localRoot && !project.remoteCwd;
  if (!configError && appConfig.value.projects.some(placeholder)) {
    await appConfig.mutate((draft) => {
      draft.projects = draft.projects.filter((project) => !placeholder(project));
      if (!draft.projects.some((project) => project.id === draft.activeProject)) draft.activeProject = draft.projects[0]?.id ?? null;
    }).catch(() => {});
  }
}

const pickedFolders = new Map();
ipcMain.handle('projects:pickFolder', async (event) => {
  if (!fromMainWindow(event)) return { ok: false, error: 'invalid_request' };
  const picked = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: '选择本机项目文件夹' });
  if (picked.canceled || !picked.filePaths[0]) return { ok: false, cancelled: true };
  const token = randomUUID();
  pickedFolders.clear();
  pickedFolders.set(token, picked.filePaths[0]);
  return { ok: true, token, path: picked.filePaths[0] };
});

for (const operation of ['list', 'add', 'update', 'remove', 'select']) {
  ipcMain.handle('projects:' + operation, async (event, request = {}) => {
    if (!fromMainWindow(event)) return { ok: false, error: 'invalid_request' };
    try {
      if (operation === 'list') return { ok: true, ...appConfig.list(), configError };
      if (configError) throw new Error('配置文件无法读取，请修复或移走后再修改。');
      const { id, name, kind, remoteCwd, pickLocal } = request;
      if (operation === 'add' || operation === 'update') {
        let localRoot;
        const token = operation === 'add' && typeof request.folderToken === 'string' ? request.folderToken : '';
        if (token) {
          localRoot = pickedFolders.get(token);
          pickedFolders.delete(token);
          if (!localRoot || kind !== 'local') throw new Error('所选文件夹已失效，请重新选择。');
        } else if (kind === 'local' && (pickLocal || operation === 'add')) {
          const picked = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: '选择本机项目文件夹' });
          if (picked.canceled) return { ok: false, cancelled: true };
          [localRoot] = picked.filePaths;
        }
        appConfig.lastInit = undefined;
        await appConfig.saveProject(operation === 'update' ? id : undefined, { name, kind, remoteCwd }, localRoot);
      } else if (operation === 'remove') {
        await appConfig.remove(id);
      } else await appConfig.select(id);
      logger?.audit('project_change', { operation, status: 'ok' });
      const init = (operation === 'add' || operation === 'update') ? appConfig.lastInit : undefined;
      return { ok: true, ...appConfig.list(), ...(init && { init }) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
}
ipcMain.handle('projects:initialCommit', async (event, { id } = {}) => {
  if (!fromMainWindow(event)) return { ok: false, error: 'invalid_request' };
  const project = appConfig?.value.projects.find((item) => item.id === id);
  if (!project?.localRoot) return { ok: false, error: '找不到该本机项目。' };
  try { return { ok: true, ...await require('./app-config').retryInitialCommit(project.localRoot) }; }
  catch (error) { return { ok: false, error: error.message }; }
});

// ---------- 服务器（首次登录时写入）----------
// { host, port, device } 加上本机保存的服务器主机公钥（userData/ssh/known_hosts）。没有就是还没登录过。
const serverFile = () => path.join(app.getPath('userData'), 'server.json');
const knownHostsFile = () => path.join(app.getPath('userData'), 'ssh', 'known_hosts');
function readServer() {
  try {
    const value = JSON.parse(fs.readFileSync(serverFile(), 'utf8'));
    return value && typeof value.host === 'string' && fs.existsSync(knownHostsFile()) ? value : null;
  } catch { return null; }
}
// native-cli-ssh.js 读的连接配置：服务器和它的主机公钥；server.json 里有 jump（可选）时，直连不通会改走这台跳板；
// transport: "wss" 时不用 SSH，全部走一条 WebSocket（ws: { name, port, host?, backup? }，见 orchestrator/ws-client.js）。
const loadConfig = () => {
  const server = readServer();
  return server ? { host: server.host, port: server.port || 22, knownHosts: knownHostsFile(), ...(server.jump && { jump: server.jump }),
    ...(server.transport === 'wss' && server.ws && { transport: 'wss', ws: server.ws }) } : {};
};

// ---------- SSH：服务器上的官方 CLI ----------
// `ssh -tt agentdesk@<host> cli <provider> <chat> <project> …`；这台电脑的项目文件夹经 SFTP 挂到服务器
// （orchestrator/native-cli-ssh.js；服务器端：orchestrator/agentdesk-cli.js）。
const { createUpdateGate, countProbe } = require('./update-gate');
const updateGate = createUpdateGate();
const UPDATE_LOCKED = '正在安装更新，暂不能开始新的任务。';
let nativeCli = null;
function nativeCliBackend() {
  nativeCli ||= require('./orchestrator/native-cli-ssh').createNativeCli({
    loadConfig,
    // Lite 自己的专用钥匙（不和完整版 AgentDesk 的 ~/.agentdesk/keys 混用）。
    keyFile: path.join(app.getPath('userData'), 'keys', 'cli_ed25519'),
    publicCopy: path.join(app.getPath('userData'), 'cli_ed25519.pub'),
    onEvent: (event) => toUi('tui:event', event),
    clientVersion: app.getVersion(),
    resolveRoot: (projectId) => {
      const project = appConfig?.value.projects.find((item) => item.id === projectId);
      return project?.kind === 'local' && typeof project.localRoot === 'string' && fs.existsSync(project.localRoot) ? project.localRoot : null;
    },
  });
  return nativeCli;
}

// ---------- 反向 SSH：CLI 里的 `pc` 命令在这台电脑的共用终端运行 ----------
// 一条不带终端的 `ssh … pcbridge`，双向 JSON 行（orchestrator/pc-bridge.js）。
let pcBridge = null;
function pcBridgeBackend() {
  const backend = nativeCliBackend();
  pcBridge ||= require('./orchestrator/pc-bridge').createPcBridge({
    spawnBridge: () => backend.bridgeProcess(),
    profile: () => undefined,
    onTerminalEvent: (event) => toUi('terminal:event', event),
  });
  return pcBridge;
}

const TERMINAL_OPS = new Set(['capabilities', 'list', 'read', 'open', 'input', 'takeover', 'resize', 'signal', 'close']);
ipcMain.handle('terminal:call', async (event, agent, threadId, op, fields = {}) => {
  if (!fromMainWindow(event) || typeof agent !== 'string' || typeof threadId !== 'string' || !threadId.startsWith('cli:') ||
      !TERMINAL_OPS.has(op) || !fields || typeof fields !== 'object' || Array.isArray(fields)) return { ok: false, error: 'invalid_request' };
  if (updateGate.locked && ['open', 'input'].includes(op)) return { ok: false, error: UPDATE_LOCKED };
  try { return { ok: true, value: await pcBridgeBackend().call(agent, threadId, op, fields) }; }
  catch (error) { return { ok: false, error: error.message }; }
});

const TUI_OPS = new Set(['status', 'open', 'input', 'resize', 'upload', 'close', 'forget', 'key']);
ipcMain.handle('tui:call', async (event, op, fields = {}) => {
  if (!fromMainWindow(event) || !TUI_OPS.has(op) || !fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return { ok: false, error: 'invalid_request' };
  }
  if (updateGate.locked && ['open', 'input', 'upload'].includes(op)) return { ok: false, error: UPDATE_LOCKED };
  try {
    const value = await nativeCliBackend().call(op, fields);
    if (op === 'open') pcBridgeBackend().start();
    return { ok: true, value };
  } catch (error) { return { ok: false, error: error.message }; }
});

// 侧栏里的 CLI 单聊列表只存在这台电脑上（服务器保存每个单聊的对话，不保存列表）。
const cliChatsFile = () => path.join(app.getPath('userData'), 'cli-chats.json');
function validCliChats(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((chat) => chat && typeof chat === 'object' && /^C[0-9a-f-]{36}$/.test(chat.id || '') &&
    typeof chat.project === 'string' && chat.project.length <= 128 && /^(claude|codex|grok|antigravity)$/.test(chat.agent || '') &&
    (chat.title === undefined || (typeof chat.title === 'string' && chat.title.length <= 200)) &&
    (chat.created === undefined || Number.isFinite(chat.created)) && (chat.full === undefined || typeof chat.full === 'boolean'))
    .slice(0, 200).map(({ id, project, agent, title, created, full }) => ({ id, project, agent, title, created, ...(full && { full: true }) }));
}
ipcMain.handle('tui:chats', (event) => {
  if (!fromMainWindow(event)) return [];
  try { return validCliChats(JSON.parse(fs.readFileSync(cliChatsFile(), 'utf8'))); } catch { return []; }
});
ipcMain.handle('tui:chats-save', (event, list) => {
  if (!fromMainWindow(event)) return false;
  const file = cliChatsFile();
  const temp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(validCliChats(list), null, 1) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
    return true;
  } catch { try { fs.unlinkSync(temp); } catch {} return false; }
});

// 连接信息（只读，给界面显示）。
ipcMain.handle('remote:config', () => {
  const server = readServer();
  return { host: server?.host || '', port: server?.port || 22, device: server?.device || '', configured: Boolean(server), projectId: appConfig?.active?.id };
});

// ---------- 首次登录（lite-setup.js）----------
const scanned = new Map();     // fingerprint -> { host, port, record }，只在本次运行里记着，确认后才写盘
const pickedKeys = new Map();  // token -> 管理员密钥文件路径（窗口只拿到一次性 token）
ipcMain.handle('setup:defaults', (event) => fromMainWindow(event)
  ? { device: readServer()?.device || setup.defaultDevice(), platform: process.platform, ...(readServer() && { host: readServer().host, port: readServer().port }) } : null);
ipcMain.handle('setup:scan', async (event, { host, port } = {}) => {
  if (!fromMainWindow(event)) return { ok: false, error: 'invalid_request' };
  try {
    const result = await setup.scan({ host, port });
    scanned.clear();
    scanned.set(result.fingerprint, result);
    return { ok: true, host: result.host, port: result.port, fingerprint: result.fingerprint };
  } catch (error) { return { ok: false, error: error.message }; }
});
ipcMain.handle('setup:pickKey', async (event) => {
  if (!fromMainWindow(event)) return { ok: false, error: 'invalid_request' };
  const picked = await dialog.showOpenDialog(win, { title: '选择登录服务器用的私钥', defaultPath: path.join(require('node:os').homedir(), '.ssh'),
    properties: ['openFile', 'showHiddenFiles'] });
  if (picked.canceled || !picked.filePaths[0]) return { ok: false, cancelled: true };
  const token = randomUUID();
  pickedKeys.clear();
  pickedKeys.set(token, picked.filePaths[0]);
  return { ok: true, token, path: picked.filePaths[0] };
});
// steps: key → register → verify；每一步的进度发给窗口（setup:progress）。
ipcMain.handle('setup:connect', async (event, request = {}) => {
  if (!fromMainWindow(event)) return { ok: false, error: 'invalid_request' };
  const found = scanned.get(request.fingerprint);
  if (!found) return { ok: false, error: '请先读取并确认服务器指纹。' };
  const progress = (step, state, text) => toUi('setup:progress', { step, state, text });
  const keyFile = request.auth === 'key' ? pickedKeys.get(request.keyToken) : undefined;
  if (request.auth === 'key' && !keyFile) return { ok: false, error: '请先选择密钥文件。' };
  const directory = path.dirname(knownHostsFile());
  const pending = knownHostsFile() + '.pending';
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(pending, found.record + '\n', { mode: 0o600 });
    progress('key', 'run', '生成这台电脑的专用钥匙');
    const backend = nativeCliBackend();
    const publicKey = await backend.call('key');
    progress('key', 'ok');
    progress('register', 'run', '登录服务器并开通钥匙');
    const { device } = await setup.register({ host: found.host, port: found.port, user: request.user, password: String(request.password || ''),
      keyFile, knownHosts: pending, device: String(request.device || '').trim(), publicKey, pty: require('./orchestrator/terminal-sessions').loadPty() });
    progress('register', 'ok');
    const before = readServer();
    const kept = before?.host === found.host ? { jump: before.jump, transport: before.transport, ws: before.ws, connectOnOpen: before.connectOnOpen } : null;   // 重新登录同一台服务器时保留备用线路
    fs.renameSync(pending, knownHostsFile());
    fs.writeFileSync(serverFile(), JSON.stringify({ host: found.host, port: found.port, device, fingerprint: found.fingerprint, ...kept }, null, 2) + '\n', { mode: 0o600 });
    progress('verify', 'run', '验证 SSH 和反向 SSH');
    pcBridge?.stop();
    await setup.verifyBridge(() => backend.bridgeProcess());
    progress('verify', 'ok');
    logger?.audit('server_setup', { status: 'ok' });
    return { ok: true, host: found.host, device };
  } catch (error) {
    try { fs.rmSync(pending, { force: true }); } catch {}
    logger?.audit('server_setup', { status: 'failed' });
    return { ok: false, error: error.message };
  } finally { pickedKeys.clear(); }
});

// ---------- 窗口与外观 ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 900, minHeight: 560,
    title: 'AgentDesk Lite',
    icon: path.join(__dirname, 'build', 'icon.png'),
    backgroundColor: translucentWindow ? '#00000000' : overlayFor('light').color,
    ...(platformName === 'mac' ? { vibrancy: 'under-window', visualEffectState: 'active' } : {}),
    ...(windowMaterial === 'acrylic' ? { backgroundMaterial: 'acrylic' } : {}),
    titleBarStyle: mac ? 'hiddenInset' : 'hidden',
    titleBarOverlay: mac ? false : overlayFor('light'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [
        '--agentdesk-os=' + platformName,
        '--agentdesk-build=' + windowsBuild,
        '--agentdesk-material=' + windowMaterial,
        '--agentdesk-version=' + app.getVersion(),
      ],
    },
  });
  win.setMenuBarVisibility(false);
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });

  // 验证用：AGENTDESK_SHOT=<png> 时加载完成后截图并退出（无界面环境自测）。
  const shot = process.env.AGENTDESK_SHOT;
  if (shot) {
    win.webContents.on('console-message', (e) => console.log('[renderer]', e.message));
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(shot, img.toPNG());
      app.quit();
    }, 1500));
  }
}

// 系统通知：窗口不在前台时，CLI 断线、退出或响铃。
ipcMain.on('notify', (event, title, body) => {
  if (!fromMainWindow(event) || typeof title !== 'string' || typeof body !== 'string' || !Notification.isSupported()) return;
  const note = new Notification({ title: title.slice(0, 80), body: body.slice(0, 200) });
  note.on('click', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
  note.show();
});
ipcMain.on('theme:set', (_e, theme) => {
  const t = theme === 'light' ? 'light' : 'dark';
  nativeTheme.themeSource = t;
  if (win && !win.isDestroyed()) {
    try { win.setTitleBarOverlay(overlayFor(t)); } catch {}
    if (!translucentWindow) win.setBackgroundColor(overlayFor(t).color);
  }
});
ipcMain.handle('platform:info', () => ({
  os: platformName, build: windowsBuild, material: windowMaterial, isWindows11: isWindows11(windowsBuild),
  version: app.getVersion(), electron: process.versions.electron,
}));

const WALLPAPER_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const wallpaperFile = () => Object.keys(WALLPAPER_TYPES).map((ext) => path.join(app.getPath('userData'), 'wallpaper' + ext)).find((file) => fs.existsSync(file));
const readWallpaper = (file) => 'data:' + WALLPAPER_TYPES[path.extname(file).toLowerCase()] + ';base64,' + fs.readFileSync(file).toString('base64');
ipcMain.handle('appearance:pickWallpaper', async () => {
  const result = await dialog.showOpenDialog(win, { title: '选择壁纸', properties: ['openFile'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
  if (result.canceled || !result.filePaths.length) return null;
  const source = result.filePaths[0];
  const ext = path.extname(source).toLowerCase();
  if (!WALLPAPER_TYPES[ext]) throw new Error('wallpaper_type');
  if (fs.statSync(source).size > 8 * 1024 * 1024) throw new Error('wallpaper_too_large');
  for (const old of Object.keys(WALLPAPER_TYPES)) { try { fs.unlinkSync(path.join(app.getPath('userData'), 'wallpaper' + old)); } catch {} }
  const target = path.join(app.getPath('userData'), 'wallpaper' + ext);
  fs.copyFileSync(source, target);
  return { name: path.basename(source), url: readWallpaper(target) };
});
ipcMain.handle('appearance:wallpaper', () => {
  const file = wallpaperFile();
  return file ? { name: path.basename(file), url: readWallpaper(file) } : null;
});
ipcMain.handle('appearance:set', (_e, settings = {}) => {
  const theme = settings.theme === 'dark' ? 'dark' : 'light';
  const skin = currentSkin = normalizeSettings(settings).skin;
  nativeTheme.themeSource = theme;
  if (win && !win.isDestroyed()) {
    try { win.setTitleBarOverlay(overlayFor(theme)); } catch {}
    if (!translucentWindow) win.setBackgroundColor(skin === 'aqua' ? (theme === 'dark' ? '#060b15' : '#eef3f9') : overlayFor(theme).color);
  }
  if (appConfig && !configError && !process.env.AGENTDESK_SHOT) {
    const appearance = { ...normalizeSettings(settings), theme };
    appConfig.mutate((draft) => {
      if (JSON.stringify(draft.appearance) === JSON.stringify(appearance)) return false;
      draft.appearance = appearance;
    }).catch(() => {});
  }
  return { theme, skin };
});

// ---------- 更新（和完整版同样的流程；updates.js、update-source.js）----------
// 新版本先问已连接的服务器，那里没有再问 GitHub Releases。不开本机端口，不用系统代理；安装总要人点一下。
let updates = null;
function startUpdates() {
  const { spawn } = require('node:child_process');
  const portable = process.platform === 'win32' && Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
  const platform = mac ? 'mac-' + process.arch : process.platform === 'win32' && process.arch === 'x64' ? (portable ? 'win-portable' : 'win-setup') : null;
  const stateFile = path.join(app.getPath('userData'), 'update-state.json');
  updateGate.register('CLI 单聊', countProbe(() => nativeCli ? nativeCli.activeCount() : 0, 'CLI 单聊正在执行（30 秒内仍有输出）'));
  updates = require('./updates').createUpdateManager({
    app, logger, gate: updateGate, manualInstall: portable, settings: appConfig.value.update || {},
    source: platform && require('./update-source').createUpdateSource({ platform, cacheDir: path.join(app.getPath('userData'), 'update-cache'),
      openRemote: (words) => readServer() ? nativeCliBackend().requestProcess(words) : null }),
    stateStore: { read: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')), write: (value) => fs.writeFileSync(stateFile, JSON.stringify(value) + '\n', { mode: 0o600 }) },
    reveal: (file) => shell.showItemInFolder(file),
    runInstaller: mac
      ? require('./mac-self-update').createMacReplace({ app, logDir: path.join(app.getPath('userData'), 'logs') })
      // The NSIS installer waits for this program to end, replaces it and opens the new one.
      : (file) => new Promise((resolve, reject) => {
        const child = spawn(file, ['--updated', '--force-run'], { detached: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      }),
    onState: (state) => toUi('updates:state', state),
  });
  updates.verifyPreviousInstall();
  updates.start();
  require('electron').powerMonitor.on('resume', () => updates.networkRestored());
}
const updateCall = (name, run) => ipcMain.handle('updates:' + name, (event, value) => fromMainWindow(event) && updates ? run(value) : { status: 'disabled' });
updateCall('state', () => updates.state);
updateCall('check', () => updates.check());
updateCall('download', () => updates.download());
updateCall('retry', () => updates.retry());
updateCall('later', () => updates.later());
updateCall('install', () => updates.install());
updateCall('watch', () => updates.watchUntilIdle());
updateCall('reveal', () => updates.revealDownload());
updateCall('online', () => { updates.networkRestored(); return true; });
updateCall('autoDownload', async (value) => {
  const result = updates.setAutoDownload(value === true);
  await appConfig.mutate((draft) => { draft.update = { ...draft.update, autoDownload: result.autoDownload }; }).catch(() => {});
  return result;
});
// 打包在应用里的 CHANGELOG.md 中本版的一节。
updateCall('changelog', () => {
  const version = app.getVersion();
  try { return { version, notes: require('./scripts/changelog-notes').changelogNotes(fs.readFileSync(path.join(__dirname, 'CHANGELOG.md'), 'utf8'), version) }; }
  catch { return { version, notes: null }; }
});

// 退出即断开：服务器上的 CLI 随连接结束，下次连上从同一段对话继续。
app.on('before-quit', () => { try { updates?.stop(); } catch {} try { nativeCli?.closeAll(); } catch {} try { pcBridge?.stop(); } catch {} });

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
  logger = createLogger(path.join(app.getPath('userData'), 'logs'), { onError: () => {} });
  await loadAppConfig();
  logger.log('application_start', { status: configError ? 'config_error' : 'ok' });
  createWindow();
  if (!process.env.AGENTDESK_SHOT) { try { startUpdates(); } catch (error) { logger.log('updates_start', { status: 'failed', code: error.code }); } }
  // server.json connectOnOpen: connected from the start, not only once a CLI chat is opened.
  if (readServer()?.connectOnOpen === true) { try { pcBridgeBackend().start(); } catch {} }
});
app.on('window-all-closed', () => app.quit());
app.on('activate', () => { if (!win) createWindow(); });
