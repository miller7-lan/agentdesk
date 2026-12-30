const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (ch) => (cb) => { const h = (_e, v) => cb(v); ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };

// main.js appends these to the renderer argv, so the platform is known synchronously.
const flag = (name, fallback) => {
  const prefix = '--agentdesk-' + name + '=';
  const found = (process.argv || []).find((arg) => String(arg).startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
};

contextBridge.exposeInMainWorld('desk', {
  lite: true,
  notify: (title, body) => ipcRenderer.send('notify', title, body),
  setTheme: (theme) => ipcRenderer.send('theme:set', theme),
  platform: process.platform,
  system: {
    os: flag('os', process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'),
    build: Number(flag('build', '0')) || 0,
    material: flag('material', 'drawn'),
    version: flag('version', ''),
  },
  platformInfo: () => ipcRenderer.invoke('platform:info'),
  appearance: {
    pickWallpaper: () => ipcRenderer.invoke('appearance:pickWallpaper'),
    wallpaper: () => ipcRenderer.invoke('appearance:wallpaper'),
    apply: (settings) => ipcRenderer.invoke('appearance:set', settings),
  },
  projects: {
    list: () => ipcRenderer.invoke('projects:list'),
    add: (project) => ipcRenderer.invoke('projects:add', project),
    pickFolder: () => ipcRenderer.invoke('projects:pickFolder'),
    update: (project) => ipcRenderer.invoke('projects:update', project),
    remove: (id) => ipcRenderer.invoke('projects:remove', { id }),
    select: (id) => ipcRenderer.invoke('projects:select', { id }),
    initialCommit: (id) => ipcRenderer.invoke('projects:initialCommit', { id }),
    onChanged: on('projects:changed'),
  },
  remote: { config: () => ipcRenderer.invoke('remote:config') },
  // 更新：检查、下载、安装都由主进程决定（updates.js、update-gate.js）。
  updates: {
    state: () => ipcRenderer.invoke('updates:state'),
    check: () => ipcRenderer.invoke('updates:check'),
    download: () => ipcRenderer.invoke('updates:download'),
    retry: () => ipcRenderer.invoke('updates:retry'),
    later: () => ipcRenderer.invoke('updates:later'),
    install: () => ipcRenderer.invoke('updates:install'),
    watch: () => ipcRenderer.invoke('updates:watch'),
    reveal: () => ipcRenderer.invoke('updates:reveal'),
    setAutoDownload: (value) => ipcRenderer.invoke('updates:autoDownload', value === true),
    online: () => ipcRenderer.invoke('updates:online'),
    changelog: () => ipcRenderer.invoke('updates:changelog'),
    onState: on('updates:state'),
  },
  // 首次登录：读指纹 → 用密码或密钥登录一次开通本机钥匙 → 验证 SSH 和反向 SSH（lite-setup.js）。
  setup: {
    defaults: () => ipcRenderer.invoke('setup:defaults'),
    scan: (target) => ipcRenderer.invoke('setup:scan', target),
    pickKey: () => ipcRenderer.invoke('setup:pickKey'),
    connect: (request) => ipcRenderer.invoke('setup:connect', request),
    onProgress: on('setup:progress'),
  },
  files: {
    // This computer's own paths of dropped files ('' for a file that has none, e.g. dragged out of a web page).
    pathsOf: (files) => [...(files || [])].map((f) => { try { return webUtils.getPathForFile(f) || ''; } catch { return ''; } }),
  },
  // 共用终端：CLI 的 `pc` 命令和人在这里输入（反向 SSH，orchestrator/pc-bridge.js）。
  terminal: {
    call: (agent, threadId, op, fields) => ipcRenderer.invoke('terminal:call', agent, threadId, op, fields),
    onEvent: on('terminal:event'),
  },
  // 原生 CLI 单聊：服务器上官方 CLI 的终端界面（SSH，orchestrator/native-cli-ssh.js）。
  tui: {
    call: (op, fields) => ipcRenderer.invoke('tui:call', op, fields),
    onEvent: on('tui:event'),
    chats: () => ipcRenderer.invoke('tui:chats'),
    saveChats: (list) => ipcRenderer.invoke('tui:chats-save', list),
  },
  // 界面以「已连接」模式运行（src/app.js 的 LIVE 判断看这个对象是否存在）；Lite 没有 Codex app-server 线路。
  codex: {},
});
