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
  side.innerHTML = `<div class="lite-head"><b>AgentDesk Lite</b><button type="button" class="lite-server" id="liteServer"></button></div>
    <div class="lite-list" id="liteList"></div>
    <button type="button" class="lite-add" id="liteAddProject">＋ 添加项目</button>`;
  const footer = document.querySelector('#navParts .side-footer');
  if (footer) side.append(footer);
  document.querySelector('.workbench').prepend(side);
  const list = side.querySelector('#liteList');

  const projects = () => D.projects.filter((project) => project.configured);
  const chatsOf = (id) => D.sessions.filter((s) => s.surface === 'cli' && s.project === id);
  const open = new Set();

  function render() {
    const active = A.sess(state.active);
    if (active) open.add(active.project);
    const html = projects().map((project) => {
      const chats = chatsOf(project.id);
      const expanded = open.has(project.id);
      return `<section class="lite-project${expanded ? ' open' : ''}">
        <div class="lite-project-row">
          <button type="button" class="lite-project-name" data-lite-project="${esc(project.id)}" title="${esc(project.localRoot || project.remoteCwd || '服务器上的项目文件夹')}">
            <span class="lite-caret">${expanded ? '▾' : '▸'}</span>${esc(project.name)}</button>
          <select class="lite-new" data-lite-new="${esc(project.id)}" aria-label="新建 CLI 单聊" title="新建 CLI 单聊">
            <option value="">＋</option>${AGENTS.map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join('')}
          </select>
        </div>
        ${expanded ? `<div class="lite-chats">${chats.map((s) => `<div class="lite-chat${s.id === state.active ? ' active' : ''}">
            <button type="button" data-lite-chat="${esc(s.id)}">${avatars?.html?.(s.agent, { size: 18, still: true }) || ''}<span>${esc(s.title || s.agent)}</span></button>
            <button type="button" class="lite-del" data-lite-del="${esc(s.id)}" title="删除这个单聊" aria-label="删除">×</button>
          </div>`).join('') || '<p class="lite-empty">还没有单聊，点右边 ＋ 选一个 CLI</p>'}</div>` : ''}
      </section>`;
    }).join('') || '<p class="lite-empty">还没有项目。点下面「添加项目」选一个本机文件夹。</p>';
    if (list.dataset.html !== html) { list.innerHTML = html; list.dataset.html = html; }
  }

  list.addEventListener('click', (event) => {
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

  // 服务器：Lite 不内置任何服务器。点它打开「连接服务器」（首次登录或换服务器）。
  const server = side.querySelector('#liteServer');
  function showServer() {
    window.desk?.remote?.config?.().then((cfg) => {
      server.textContent = cfg?.configured ? `${cfg.host} · ${cfg.device}` : '未连接服务器，点这里登录';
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
