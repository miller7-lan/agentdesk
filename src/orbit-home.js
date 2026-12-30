// The start page (「新建对话」), after Orbit: one question, one box. Sending opens a new CLI chat in the chosen
// project; native-cli.js types the task into the CLI once that is ready, and the person presses Enter there.
(() => {
  const A = window.__desk;
  if (!A?.LIVE || !window.desk?.lite) return;
  const { $, esc, D, store } = A;
  const AGENTS = [['antigravity', 'Antigravity'], ['claude', 'Claude Code'], ['codex', 'Codex'], ['grok', 'Grok Build']];
  const svg = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
  const EMBLEM = `<svg class="orbit-emblem" viewBox="0 0 44 44" aria-hidden="true">${[-30, 30, 90].map((angle) =>
    `<ellipse cx="22" cy="22" rx="19.5" ry="8" transform="rotate(${angle} 22 22)"/>`).join('')}<circle cx="22" cy="22" r="3"/></svg>`;
  const STARTERS = [
    ['创建网站', '帮我规划一个网站，先问我几个问题。', '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>'],
    ['整理文件', '请先分析这个项目的目录结构，给我一份整理方案，先不要修改。', '<path d="M3 6h6l2 2h10v11H3z"/>'],
    ['解释代码', '请用简单的语言介绍这个项目的代码结构。', '<path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 5l-4 14"/>'],
  ];
  const box = $('#homeEmpty');
  box.classList.add('orbit-home');
  box.innerHTML = `<div class="orbit-start">
      <h1>${EMBLEM}<span>今天想做些什么？</span></h1>
      <form class="orbit-composer" id="homeForm">
        <textarea id="homeInput" rows="2" maxlength="12000" aria-label="任务" placeholder="描述任务，例如：帮我检查这个项目…"></textarea>
        <div class="orbit-files" id="homeFiles" hidden></div>
        <div class="orbit-composer-bar">
          <button type="button" class="icon-btn" id="homeAttach" title="添加文件" aria-label="添加文件">${svg('<path d="M12 5v14M5 12h14"/>')}</button>
          <span class="orbit-pick">${svg('<path d="M3 6h6l2 2h10v11H3z"/>')}<select id="homeProject" aria-label="项目"></select></span>
          <button type="button" class="orbit-access" id="homeAccess" title="agy 执行操作前是否询问你">${svg('<path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6l-8-3z"/>')}<span></span></button>
          <div class="grow"></div>
          <span class="orbit-pick"><select id="homeAgent" aria-label="使用的 CLI">${AGENTS.map(([id, name]) => `<option value="${id}">${name}</option>`).join('')}</select></span>
          <button type="submit" class="orbit-send" id="homeSend" title="开始（Enter）" aria-label="开始">${svg('<path d="M12 19V5m-6 6 6-6 6 6"/>')}</button>
        </div>
        <input type="file" id="homeFile" multiple hidden />
      </form>
      <div class="orbit-under"><span>任务会先填进 CLI 的输入框，确认后按 Enter 发送</span><span>Enter 开始 · Shift+Enter 换行</span></div>
      <div class="orbit-starters">${STARTERS.map(([label, , icon], index) => `<button type="button" data-starter="${index}">${svg(icon)}${label}</button>`).join('')}</div>
    </div>
    <button type="button" class="orbit-open" id="homeOpen">打开本机项目…</button>`;
  const input = $('#homeInput');
  const project = $('#homeProject');
  const agent = $('#homeAgent');
  let files = [];
  let chosen = null;
  let busy = false;

  const projects = () => D.projects.filter((item) => item.configured);
  function render() {
    const list = projects();
    if (!list.some((item) => item.id === chosen)) chosen = list[0]?.id || null;
    const html = list.map((item) => `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join('') + '<option value="+">选择文件夹…</option>';
    if (project.dataset.html !== html) { project.innerHTML = html; project.dataset.html = html; }
    project.value = chosen || '+';
    const access = $('#homeAccess');
    const full = window.AgentDeskNativeCli?.isFull() === true;
    access.hidden = agent.value !== 'antigravity';
    access.classList.toggle('on', full);
    access.setAttribute('aria-pressed', String(full));
    access.querySelector('span').textContent = full ? '完全自动' : '每次询问';
    $('#homeSend').classList.toggle('empty', !input.value.trim() && !files.length);
    const pills = files.map((file, index) => `<span>${esc(file.name)}<button type="button" data-file="${index}" aria-label="移除">×</button></span>`).join('');
    $('#homeFiles').hidden = !files.length;
    $('#homeFiles').innerHTML = pills;
  }
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 168) + 'px'; };

  function open(id) {
    chosen = id || A.sess(A.state.active)?.project || chosen;
    A.state.active = null;
    A.renderAll();
    if (chosen) window.AgentDeskProjects?.select(chosen);
    requestAnimationFrame(() => input.focus());
  }
  async function addProject() {
    const added = await window.AgentDeskProjects?.quickAdd();
    if (typeof added === 'string') chosen = added;
    render();
    return Boolean(added);
  }
  async function start() {
    if (busy) return;
    const prompt = input.value.trim();
    busy = true;
    try {
      if (!chosen && !await addProject()) return;
      // A failure here keeps what was written.
      window.AgentDeskNativeCli.create(chosen, agent.value, undefined, { title: window.AgentDeskFirstTask.titleOf(prompt), prompt, files });
      store.set('homeAgent', agent.value);
      input.value = '';
      files = [];
      grow();
    } catch (error) { A.toast('没能开始：' + (error?.message || error)); }
    finally { busy = false; render(); }
  }

  const saved = store.get('homeAgent', 'antigravity');
  agent.value = AGENTS.some(([id]) => id === saved) ? saved : 'antigravity';
  $('#homeForm').addEventListener('submit', (event) => { event.preventDefault(); start(); });
  input.addEventListener('input', () => { grow(); render(); });
  input.addEventListener('keydown', (event) => {
    // Enter starts, Shift+Enter is a new line; Enter that only picks a Chinese candidate does neither.
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); start(); }
  });
  project.addEventListener('change', () => {
    if (project.value === '+') { render(); addProject(); return; }
    chosen = project.value;
    window.AgentDeskProjects?.select(chosen);
  });
  agent.addEventListener('change', render);
  $('#homeAccess').addEventListener('click', async () => { await window.AgentDeskNativeCli.setFull(!window.AgentDeskNativeCli.isFull()); render(); });
  const addFiles = (list) => { files = [...files, ...list].slice(0, 10); render(); };
  $('#homeAttach').addEventListener('click', () => $('#homeFile').click());
  $('#homeFile').addEventListener('change', (event) => { addFiles(event.target.files); event.target.value = ''; });
  $('#homeFiles').addEventListener('click', (event) => {
    const index = event.target.closest('[data-file]')?.dataset.file;
    if (index !== undefined) { files.splice(Number(index), 1); render(); }
  });
  box.addEventListener('paste', (event) => {
    if (event.clipboardData?.files?.length && !event.clipboardData.getData('text/plain')) { event.preventDefault(); addFiles(event.clipboardData.files); }
  });
  box.addEventListener('dragover', (event) => { if (event.dataTransfer?.types?.includes('Files')) event.preventDefault(); });
  box.addEventListener('drop', (event) => { if (event.dataTransfer?.files?.length) { event.preventDefault(); addFiles(event.dataTransfer.files); } });
  box.addEventListener('click', (event) => {
    const index = event.target.closest('[data-starter]')?.dataset.starter;
    if (index === undefined) return;
    if (input.value.trim() && !STARTERS.some(([, text]) => text === input.value)) { A.toast('输入框里已有内容，请先清空'); return; }
    input.value = STARTERS[index][1];
    grow();
    render();
    input.focus();
  });
  $('#homeOpen').addEventListener('click', addProject);
  window.AgentDeskHome = { open, render };
  A.renderAll();
})();
