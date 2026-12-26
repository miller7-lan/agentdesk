(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AgentDeskUpdates = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // The update dialog. What each button may do in each state is decided here from the state the main process sends
  // (updates.js); the main process checks again on every click, so this only decides what is clickable and shown.

  const STATUS_TEXT = {
    disabled: '此安装不支持在应用内更新（开发版本，或系统不受支持）。',
    idle: '尚未检查更新。',
    checking: '正在检查更新…',
    current: '当前已是最新版本。',
    available: '发现新版本。',
    downloading: '正在下载更新…',
    download_failed: '下载失败，可以重试。',
    ready: '下载完成，等待安装。',
    deferred_busy: '有任务正在运行，暂缓更新。',
    installing: '正在安装更新，AgentDesk Lite 将重新启动…',
    install_failed: '更新失败，当前版本仍可正常使用。',
    updated: '更新成功。',
  };
  const ERROR_TEXT = {
    network: '连不上更新来源（服务器和 GitHub），稍后会再试',
    disk: '无法写入更新文件，请检查磁盘空间和权限',
    checksum_mismatch: '更新包校验失败，已拒绝',
    invalid_metadata: '更新信息无效',
    transfer: '传输中断',
    version_unchanged: '重新启动后版本没有变化，可能安装被取消或失败',
    cancelled: '下载已取消',
    failed: '未知错误',
  };

  function formatBytes(value) {
    if (!Number.isFinite(value) || value < 0) return '未知';
    if (value < 1024) return value + ' B';
    const units = ['KB', 'MB', 'GB'];
    let size = value / 1024;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
    return size.toFixed(size >= 100 ? 0 : 1) + ' ' + units[unit];
  }

  function formatSeconds(value) {
    if (!Number.isFinite(value) || value <= 0) return null;
    if (value < 60) return value + ' 秒';
    if (value < 3600) return Math.ceil(value / 60) + ' 分钟';
    return (value / 3600).toFixed(1) + ' 小时';
  }

  // Which buttons are clickable (the table agreed in the plan, D5). "重启并更新" is never clickable while a task runs
  // or the task state cannot be confirmed, and there is no override.
  function buttonsFor(state) {
    const status = state?.status || 'disabled';
    const manual = state?.manualInstall === true;
    const b = { check: false, download: false, retry: false, later: false, install: false, reveal: false, watch: false };
    switch (status) {
      case 'idle': case 'current': case 'updated': b.check = true; break;
      case 'available': Object.assign(b, { check: true, download: true, later: !state.deferred }); break;
      case 'downloading': b.later = true; break;
      case 'download_failed': Object.assign(b, { check: true, retry: true, later: true }); break;
      case 'ready': Object.assign(b, { check: true, later: !state.deferred, install: !manual, reveal: manual }); break;
      case 'deferred_busy': Object.assign(b, { check: true, later: true, watch: true }); break;
      case 'install_failed': Object.assign(b, { check: true, retry: false, later: true }); break;
      default: break;
    }
    return b;
  }

  function describe(state, current) {
    const status = state?.status || 'disabled';
    const lines = [];
    if (state?.currentVersion) lines.push('当前版本 ' + state.currentVersion);
    if (state?.targetVersion) {
      lines.push('目标版本 ' + state.targetVersion);
      if (Number.isFinite(state.size)) lines.push('更新包大小 ' + formatBytes(state.size));
    }
    const progress = state?.progress;
    let progressText = '';
    if (status === 'downloading' && progress) {
      progressText = Math.round(progress.percent) + '%，' + formatBytes(progress.transferred) + ' / ' + formatBytes(progress.total);
      if (progress.bytesPerSecond) progressText += '，' + formatBytes(progress.bytesPerSecond) + '/s';
      const eta = formatSeconds(progress.etaSeconds);
      if (eta) progressText += '，约剩 ' + eta;
    }
    const reasons = status === 'deferred_busy' || state?.gate ? (state.gate?.reasons || []) : [];
    let notice = '';
    if (status === 'ready' && state.manualInstall) notice = '你用的是便携版，需要手动换成新文件：打开下载位置，退出 AgentDesk Lite 后改用新的程序。';
    else if (status === 'ready') notice = '点「重启并更新」后，应用会关闭、安装并重新打开；CLI 对话会保留。';
    if (status === 'deferred_busy') notice = state.gate?.state === 'unknown'
      ? '无法确认任务状态，暂不能安装。确认以下各项结束后再试：'
      : '以下任务仍在运行，结束后才能安装：';
    if (state?.tasksFinished) notice = '任务都已结束，可以重启并更新。';
    if (state?.withdrawn) notice = '该版本已撤回，不再安装。';
    const error = state?.error || state?.checkError;
    return {
      status, title: STATUS_TEXT[status] || STATUS_TEXT.disabled, lines, progressText,
      percent: status === 'downloading' && progress ? Math.max(0, Math.min(100, progress.percent)) : null,
      reasons, notice, error: error ? (ERROR_TEXT[error] || ERROR_TEXT.failed) : '',
      autoDownload: state?.autoDownload === true, autoDownloadAvailable: status !== 'disabled',
      ...changes(state, current),
    };
  }

  // Changelog lines ("- …" in CHANGELOG.md) as list items: the new version's notes from the server while one is on
  // offer, otherwise this version's own section bundled with the app.
  function noteLines(text) {
    return String(text || '').split(/\r?\n/).map((line) => line.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean).slice(0, 40);
  }
  function changes(state, current) {
    if (state?.targetVersion && state.notes) return { notesTitle: state.targetVersion + ' 更新内容', notes: noteLines(state.notes) };
    if (current?.notes && current.version) return { notesTitle: '本版（' + current.version + '）更新内容', notes: noteLines(current.notes) };
    return { notesTitle: '', notes: [] };
  }

  // The notice in the sidebar: shown as soon as a version is found, until it is installed or put off.
  function bannerText(state) {
    if (!state || state.deferred) return '';
    const version = state.targetVersion;
    switch (state.status) {
      case 'available': return `有新版本 ${version}，点此查看`;
      case 'downloading': return `正在下载新版本 ${version}（${Math.floor(state.progress?.percent || 0)}%）`;
      case 'ready': return state.manualInstall ? `新版本 ${version} 已下载，点此查看` : `新版本 ${version} 已下载，点此更新`;
      case 'deferred_busy': return `新版本 ${version}：等 CLI 空闲后可更新`;
      case 'download_failed': return `新版本 ${version} 下载失败，点此重试`;
      case 'install_failed': return '更新没有成功，点此查看';
      case 'updated': return `已更新到 ${state.currentVersion}，点此看更新内容`;
      default: return '';
    }
  }

  function mount(document, api) {
    const $ = (id) => document.getElementById(id);
    const open = $('updatesOpen');
    const dialog = $('updatesDialog');
    const banner = $('updatesBanner');
    if (!open || !dialog || !api) return null;
    const els = {
      title: $('updatesTitleStatus'), lines: $('updatesLines'), bar: $('updatesProgress'), progress: $('updatesProgressText'),
      notesBox: $('updatesNotesBox'), notesTitle: $('updatesNotesTitle'), notes: $('updatesNotes'),
      notice: $('updatesNotice'), reasons: $('updatesReasons'), error: $('updatesError'), auto: $('updatesAutoDownload'),
      buttons: {
        check: $('updatesCheckNow'), download: $('updatesDownload'), retry: $('updatesRetry'), later: $('updatesLater'),
        install: $('updatesInstall'), reveal: $('updatesReveal'), watch: $('updatesWatch'),
      },
    };
    let state = { status: 'disabled' };
    let current = null;
    let busy = false;
    let seenUpdated = false;
    function render(next) {
      state = next || state;
      const view = describe(state, current);
      els.title.textContent = view.title;
      if (els.notesBox) {
        els.notesBox.hidden = view.notes.length === 0;
        els.notesTitle.textContent = view.notesTitle;
        els.notes.replaceChildren(...view.notes.map((text) => Object.assign(document.createElement('li'), { textContent: text })));
      }
      els.lines.replaceChildren(...view.lines.map((text) => Object.assign(document.createElement('li'), { textContent: text })));
      els.bar.hidden = view.percent === null;
      if (view.percent !== null) els.bar.value = view.percent;
      els.progress.textContent = view.progressText;
      els.notice.textContent = view.notice;
      els.reasons.replaceChildren(...view.reasons.map((text) => Object.assign(document.createElement('li'), { textContent: text })));
      els.error.textContent = view.error;
      els.auto.checked = view.autoDownload;
      els.auto.disabled = !view.autoDownloadAvailable;
      els.auto.title = view.autoDownloadAvailable ? '发现新版本时在后台下载，安装仍要你确认' : '';
      const allowed = buttonsFor(state);
      for (const [name, button] of Object.entries(els.buttons)) {
        button.disabled = busy || !allowed[name];
        button.hidden = (name === 'reveal' && !state.manualInstall) || (name === 'watch' && state.status !== 'deferred_busy') ||
          (name === 'install' && state.manualInstall === true);
      }
      open.classList.toggle('has-update', ['available', 'ready', 'deferred_busy'].includes(state.status));
      if (banner) {
        const text = seenUpdated && state.status === 'updated' ? '' : bannerText(state);
        banner.hidden = !text;
        if (banner.textContent !== text) banner.textContent = text;
      }
    }
    const act = (name, call) => els.buttons[name].addEventListener('click', async () => {
      busy = true;
      render();
      try { const result = await call(); if (result && result.status) state = result; } catch {}
      busy = false;
      render(await api.state().catch(() => state));
    });
    act('check', () => api.check());
    act('download', () => api.download());
    act('retry', () => api.retry());
    act('later', () => api.later());
    act('install', () => api.install());
    act('reveal', () => api.reveal());
    act('watch', () => api.watch());
    els.auto.addEventListener('change', async () => {
      const result = await api.setAutoDownload(els.auto.checked).catch(() => null);
      if (!result?.ok) els.auto.checked = !els.auto.checked;
      render(await api.state().catch(() => state));
    });
    api.onState((next) => render(next));
    open.hidden = false;
    const show = async () => {
      render(await api.state().catch(() => state));
      if (state.status === 'updated') { seenUpdated = true; render(); }
      if (!dialog.open) dialog.showModal();
    };
    open.addEventListener('click', show);
    banner?.addEventListener('click', show);
    if (typeof window !== 'undefined') window.addEventListener('online', () => api.online());
    api.state().then(render, () => render());
    if (api.changelog) api.changelog().then((value) => { current = value; render(); }, () => {});
    return { render };
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined' && window.desk && window.desk.updates) {
    mount(document, window.desk.updates);
  }

  return { buttonsFor, describe, bannerText, formatBytes, mount, STATUS_TEXT };
});
