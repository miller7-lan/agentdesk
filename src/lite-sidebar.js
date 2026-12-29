// AgentDesk Lite 侧栏：项目 → 它的 CLI 单聊。取代完整版的群聊两级菜单（lancer-shell.js / orchestrator.js）。
// app.js 的 renderSidebar() 调 window.__group.syncLancer()，这里接上同一个入口。
(() => {
  const A = window.__desk;
  if (!A) return;
  const { $, esc, D, state } = A;
  const avatars = window.AgentDeskAvatars;
  const AGENTS = [['claude', 'Claude Code'], ['codex', 'Codex CLI'], ['grok', 'Grok Build'], ['antigravity', 'Antigravity CLI']];

  const side = document.createElement('aside');
  side.className = 'lite-side';
  side.setAttribute('aria-label', '项目和单聊');
  const icon = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
  const FOLDER = icon('<path d="M3 6h6l2 2h10v11H3z"/>');
  const FOLDER_OPEN = icon('<path d="M3 19V6h6l2 2h8v3M3 19l3-8h16l-3 8z"/>');
  const key = (name) => window.AgentDeskPlatform?.shortcutLabel(window.desk?.system?.os, name) || '';
  side.innerHTML = `<div class="lite-head"><b>AgentDesk Lite</b></div>
    <nav class="lite-nav" aria-label="操作">
      <button type="button" class="lite-row" id="liteHome">${icon('<path d="M12 4H5v15h15v-7"/><path d="m10 14 1-4 8-7 3 3-8 7z"/>')}<span>新建对话</span><kbd>${key('N')}</kbd></button>
      <button type="button" class="lite-row" id="liteSearch" aria-expanded="false">${icon('<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/>')}<span>搜索对话</span><kbd>${key('K')}</kbd></button>
      <input type="search" class="lite-query" id="liteQuery" placeholder="搜索对话或项目" aria-label="搜索对话或项目" hidden />
      <button type="button" class="lite-row" id="liteTerminal">${icon('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>')}<span>共用终端</span></button>
    </nav>
    <div class="lite-section"><span>项目</span><button type="button" class="icon-btn" id="liteAddProject" title="添加项目" aria-label="添加项目">${icon('<path d="M3 6h6l2 2h10v11H3zM12 11v5M9.5 13.5h5"/>')}</button></div>
    <div class="lite-list" id="liteList"></div>
    <button type="button" class="lite-update" id="updatesBanner" aria-live="polite" hidden></button>
    <div class="lite-foot"><span class="lite-badge" aria-hidden="true">A</span><button type="button" class="lite-server" id="liteServer"></button></div>`;
  const footer = document.querySelector('#navParts .side-footer');
  if (footer) side.querySelector('.lite-foot').append(footer);
  // Icons, so that the computer's name has room next to them.
  for (const [id, label, path] of [['workspaceSettings', '项目设置', '<path d="M3 6h6l2 2h10v11H3z"/>'], ['updatesOpen', '更新', '<path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/>']]) {
    const button = side.querySelector('#' + id);
    if (!button) continue;
    button.innerHTML = icon(path);
    button.title = label;
    button.setAttribute('aria-label', label);
  }
  document.querySelector('.workbench').prepend(side);
  const list = side.querySelector('#liteList');

  const projects = () => D.projects.filter((project) => project.configured);
  const chatsOf = (id) => D.sessions.filter((s) => s.surface === 'cli' && s.project === id);
  const open = new Set();
  let shownChat = null;
  let query = '';
  const ago = (at) => {
    if (!at) return '';
    const minutes = Math.floor((Date.now() - at) / 60000);
    return minutes < 1 ? '刚刚' : minutes < 60 ? minutes + ' 分' : minutes < 1440 ? Math.floor(minutes / 60) + ' 小时' : Math.floor(minutes / 1440) + ' 天';
  };

  function render() {
    if (list.querySelector('.rename-input')) return;   // redrawn when the renaming ends
    // The project of a newly opened chat unfolds; after that it stays the way the person left it.
    const active = A.sess(state.active);
    if (active && state.active !== shownChat) open.add(active.project);
    shownChat = active ? state.active : null;
    side.querySelector('#liteHome').classList.toggle('active', !active);
    const has = (text) => String(text || '').toLowerCase().includes(query);
    const html = projects().map((project) => {
      const all = chatsOf(project.id);
      const chats = !query || has(project.name) ? all : all.filter((s) => has(s.title) || has(s.agent));
      if (query && !chats.length && !has(project.name)) return '';
      const expanded = Boolean(query) || open.has(project.id);
      return `<section class="lite-project${expanded ? ' open' : ''}">
        <div class="lite-project-row" data-project-row="${esc(project.id)}">
          <button type="button" class="lite-project-name" data-lite-project="${esc(project.id)}" title="${esc(project.localRoot || project.remoteCwd || '服务器上的项目文件夹')}">
            ${expanded ? FOLDER_OPEN : FOLDER}<span>${esc(project.name)}</span></button>
          <button type="button" class="lite-more" data-lite-more="${esc(project.id)}" title="更多操作" aria-label="${esc(project.name)}：更多操作" aria-haspopup="menu">···</button>
          <select class="lite-new" data-lite-new="${esc(project.id)}" aria-label="新建 CLI 单聊" title="新建 CLI 单聊">
            <option value="">＋</option>${AGENTS.map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join('')}
          </select>
        </div>
        ${expanded ? `<div class="lite-chats">${chats.map((s) => `<div class="lite-chat${s.id === state.active ? ' active' : ''}" data-lite-row="${esc(s.id)}">
            <button type="button" data-lite-chat="${esc(s.id)}">${avatars?.html?.(s.agent, { size: 18, still: true }) || ''}<span class="lite-title">${esc(s.title || s.agent)}</span><small>${ago(s.created)}</small></button>
            <button type="button" class="lite-del" data-lite-del="${esc(s.id)}" title="删除这个单聊" aria-label="删除">×</button>
          </div>`).join('') || '<p class="lite-empty">还没有对话</p>'}</div>` : ''}
      </section>`;
    }).join('') || `<p class="lite-empty">${query ? '没有找到' : '还没有项目，点上面的文件夹图标添加'}</p>`;
    if (list.dataset.html !== html) { list.innerHTML = html; list.dataset.html = html; }
  }

  // Renaming in place, as in the full app: Enter or clicking elsewhere saves, Esc leaves it.
  function startRename(s) {
    const label = list.querySelector(`[data-lite-row="${CSS.escape(s.id)}"] [data-lite-chat]`);
    if (!label || list.querySelector('.rename-input')) return;
    const input = document.createElement('input');
    input.className = 'rename-input';
    input.maxLength = 80;
    input.value = s.title;
    input.setAttribute('aria-label', '单聊名称');
    label.replaceWith(input);
    input.focus(); input.select();
    let ended = false;
    const done = (save) => {
      if (ended) return;
      ended = true;
      const title = input.value.trim();
      if (save && title) s.title = title;              // native-cli.js saves the list when a title changes
      input.remove();
      list.dataset.html = '';
      A.renderAll();
    };
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.isComposing) return;                   // Enter that only picks a Chinese candidate
      if (event.key === 'Enter') done(true);
      if (event.key === 'Escape') done(false);
    });
    input.addEventListener('blur', () => done(true));
  }

  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.hidden = true;
  menu.innerHTML = '<button type="button" data-c="rename">重命名</button><button type="button" data-c="delete" class="danger">删除…</button>';
  document.body.append(menu);
  list.addEventListener('contextmenu', (event) => {
    const id = event.target.closest('[data-lite-row]')?.dataset.liteRow;
    if (!id || event.target.closest('.rename-input')) return;
    event.preventDefault();
    menu.dataset.id = id;
    menu.hidden = false;
    menu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - menu.offsetWidth)) + 'px';
    menu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - menu.offsetHeight)) + 'px';
  });
  menu.addEventListener('click', (event) => {
    const action = event.target.dataset.c;
    const s = A.sess(menu.dataset.id);
    menu.hidden = true;
    if (!s) return;
    if (action === 'rename') startRename(s);
    else if (action === 'delete') window.AgentDeskNativeCli?.remove(s);
  });
  window.addEventListener('pointerdown', (event) => { if (!menu.contains(event.target)) menu.hidden = true; });
  window.addEventListener('keydown', (event) => { if (event.key === 'Escape') menu.hidden = true; });
  list.addEventListener('dblclick', (event) => {
    const s = A.sess(event.target.closest('[data-lite-chat]')?.dataset.liteChat);
    if (s) startRename(s);
  });
  // Clicking the sidebar does not take the keyboard from the CLI: the next Enter would press the button again.
  side.addEventListener('mousedown', (event) => {
    if (!event.target.closest('button')) return;
    event.preventDefault();
    list.querySelector('.rename-input')?.blur();
  });

  list.addEventListener('click', (event) => {
    const more = event.target.closest('[data-lite-more]');
    if (more) { window.__projectMenu?.open(more.dataset.liteMore, more); return; }
    const project = event.target.closest('[data-lite-project]')?.dataset.liteProject;
    if (project) {
      if (open.has(project)) open.delete(project); else open.add(project);
      window.AgentDeskProjects?.select(project);
      render();
      return;
    }
    const chat = event.target.closest('[data-lite-chat]')?.dataset.liteChat;
    if (chat) { A.openSession(chat); return; }
    const del = event.target.closest('[data-lite-del]')?.dataset.liteDel;
    const s = del && A.sess(del);
    if (s) window.AgentDeskNativeCli?.remove(s);
  });
  list.addEventListener('change', (event) => {
    const select = event.target.closest('[data-lite-new]');
    if (!select || !select.value) return;
    const agent = select.value;
    select.value = '';
    open.add(select.dataset.liteNew);
    A.newDirect(select.dataset.liteNew, agent);
  });
  side.querySelector('#liteAddProject').addEventListener('click', () => window.AgentDeskProjects?.quickAdd());
  side.querySelector('#liteHome').addEventListener('click', () => window.AgentDeskHome?.open());
  side.querySelector('#liteTerminal').addEventListener('click', () => {
    if (!A.sess(state.active)) { A.toast('先打开一个对话，共用终端跟着对话走'); return; }
    window.AgentDeskTerminal?.show(true);
  });

  const queryBox = side.querySelector('#liteQuery');
  function search(on) {
    queryBox.hidden = !on;
    side.querySelector('#liteSearch').setAttribute('aria-expanded', String(on));
    queryBox.value = query = '';
    render();
    if (on) queryBox.focus();
  }
  side.querySelector('#liteSearch').addEventListener('click', () => search(queryBox.hidden));
  queryBox.addEventListener('input', () => { query = queryBox.value.trim().toLowerCase(); render(); });
  queryBox.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); search(false); } });

  // The sidebar folds away (Ctrl/⌘ B or the button in the header) and stays that way for the next start.
  function toggleSide(on = side.hidden) {
    side.hidden = !on;
    document.body.classList.toggle('side-hidden', !on);
    A.store.set('sideOpen', on);
  }
  document.querySelector('#sideToggle')?.addEventListener('click', () => toggleSide());
  toggleSide(A.store.get('sideOpen', true));
  window.AgentDeskSide = { toggle: () => toggleSide() };
  window.AgentDeskLancer = { focusSearch: () => { toggleSide(true); search(true); } };
  setInterval(render, 60000);   // the times

  // 服务器：Lite 不内置任何服务器。点它打开「连接服务器」（首次登录或换服务器）。
  const server = side.querySelector('#liteServer');
  function showServer() {
    window.desk?.remote?.config?.().then((cfg) => {
      server.innerHTML = cfg?.configured ? `<b>${esc(cfg.device)}</b><small>${esc(cfg.host)}</small>` : '<b>未连接服务器</b><small>点这里登录</small>';
      side.querySelector('.lite-badge').textContent = (cfg?.device || 'A').slice(0, 1).toUpperCase();
      server.classList.toggle('missing', !cfg?.configured);
      server.title = cfg?.configured ? '点击重新登录或更换服务器' : '首次使用：登录你的服务器';
    }).catch(() => {});
  }
  server.addEventListener('click', () => window.AgentDeskSetup?.open());
  window.addEventListener('agentdesk:server', showServer);
  showServer();

  window.__group = { syncLancer: render, hasGroup: () => false };
  window.AgentDeskNativeCli?.restore?.();
  render();
})();
