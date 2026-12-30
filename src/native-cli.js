// Native CLI single chats: the official CLI (Claude Code, Codex, Grok Build, Antigravity) in its own TUI, running on
// VPS2 in this project and shown here exactly as it draws itself. AgentDesk adds around it: the connection and its
// state, the project, the edit / read-only choice, uploads (drag, paste, button), reconnect-and-continue, and
// keyboard behaviour that matches this computer (Windows Terminal on Windows, Terminal.app on a Mac).
(() => {
  const A = window.__desk;
  const api = window.desk?.tui;
  if (!A?.LIVE || !api || !window.Terminal) return;
  const { $, esc } = A;
  const mac = (window.desk?.system?.os || navigator.platform || '').toLowerCase().includes('mac');
  const CHAT_AGENTS = ['claude', 'grok', 'antigravity'];
  const agentOf = (s) => { const agent = s?.provider || s?.agent; return CHAT_AGENTS.includes(agent) ? agent : 'codex'; };
  const CLI_NAMES = { claude: 'Claude Code', codex: 'Codex CLI', grok: 'Grok Build', antigravity: 'Antigravity CLI' };
  const STATES = {
    connecting: ['wait', '正在连接 服务器…'], ready: ['ok', '已连接'], disconnected: ['err', '连接中断'],
    exited: ['idle', 'CLI 已退出'], closed: ['idle', '未启动'], failed: ['err', '启动失败'],
    reconnecting: ['wait', '断线，正在重连…（CLI 仍在服务器上运行）'], not_enabled: ['err', '这台电脑未开通'],
  };
  const ERRORS = {
    tui_unavailable: '这台电脑上没有原生单聊服务（需要 Windows 或 Mac 版 AgentDesk 并已连上服务器）。',
    native_mount_timeout: '挂载项目超时：请检查服务器连接后重试。',
    native_bridge_disconnected: '和服务器的连接断开了。',
    native_session_requires_private_namespace: '服务器 的原生 CLI 服务版本不对，请联系管理员更新服务器。',
    native_codex_profile_unavailable: '服务器 上的 Codex 没有登录。',
    native_provider_profile_requires_service_account: '服务器 上这个 CLI 的账户没有配置好。',
  };
  const explain = (error) => {
    const text = String(error?.message || error || '');
    return ERRORS[text.split(':')[0]] || text;
  };

  // ---------- markup ----------
  const center = document.querySelector('main.center');
  if (!center) return;

  const view = document.createElement('section');
  view.className = 'native-cli';
  view.id = 'nativeCli';
  view.hidden = true;
  view.setAttribute('aria-label', '原生 CLI');
  view.innerHTML = `
    <header class="native-cli-bar">
      <span class="native-cli-avatar" id="nativeCliAvatar"></span>
      <div class="native-cli-title"><strong id="nativeCliName"></strong><span id="nativeCliWhere"></span></div>
      <span class="native-cli-state" id="nativeCliState"><span class="dot"></span><span></span></span>
      <div class="grow"></div>
      <button type="button" class="icon-btn" id="nativeCliUpload" title="上传文件给 CLI（也可以直接拖进来或粘贴图片）"><svg viewBox="0 0 24 24"><path d="M16 7l-7.5 7.5a2.5 2.5 0 0 0 3.5 3.5L19 11a4.5 4.5 0 0 0-6.4-6.4L5 12.2"/></svg></button>
      <button type="button" class="icon-btn" id="nativeCliHelp" title="帮助：原生 CLI 怎么用"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01"/></svg></button>
      <button type="button" class="btn" id="nativeCliBack" hidden title="回到这一步的过程记录；终端在后台保持连接">回到过程</button>
      <button type="button" class="btn primary" id="nativeCliHandback" hidden title="结束接管：成员在同一个会话里接着做这一步">交还给主控继续</button>
      <button type="button" class="btn" id="nativeCliReceipt" hidden>查看交接状态</button>
      <button type="button" class="btn" id="nativeCliHandoff">转交</button>
      <button type="button" class="btn" id="nativeCliRestart" title="重新连接并继续上次的对话">重新连接</button>
      <button type="button" class="btn" id="nativeCliStop" title="结束这个 CLI（对话记录保留，下次打开会继续）">结束</button>
    </header>
    <div class="native-cli-first" id="nativeCliFirst" role="status" hidden>
      <span id="nativeCliFirstText"></span>
      <button type="button" class="btn" id="nativeCliFirstFill">现在填入</button>
      <button type="button" class="btn" id="nativeCliFirstCopy">复制</button>
      <button type="button" class="icon-btn" id="nativeCliFirstClose" title="不用了" aria-label="不用了"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    </div>
    <div class="native-cli-body">
      <div class="native-cli-screen" id="nativeCliScreen"></div>
      <div class="native-cli-cover" id="nativeCliCover" hidden>
        <div class="native-cli-card">
          <span class="native-cli-card-avatar" id="nativeCliCardAvatar"></span>
          <h2 id="nativeCliCardTitle"></h2>
          <p id="nativeCliCardText"></p>
          <button type="button" class="btn primary" id="nativeCliStart"></button>
        </div>
      </div>
      <div class="native-cli-drop" id="nativeCliDrop" hidden><span>松开填入文件路径（按住 Shift 松开改为上传）</span></div>
    </div>
    <footer class="native-cli-tools" id="nativeCliTools">
      <button type="button" class="chip" data-cli-tool="upload" title="上传文件给 CLI（也可以直接拖进来或粘贴图片）"><svg viewBox="0 0 24 24"><path d="M16 7l-7.5 7.5a2.5 2.5 0 0 0 3.5 3.5L19 11a4.5 4.5 0 0 0-6.4-6.4L5 12.2"/></svg>附件</button>
      <button type="button" class="chip" data-cli-tool="terminal" title="你电脑上的共用终端：CLI 用 pc 命令在这里执行，你可以随时输入、中断、接管"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>终端</button>
      <button type="button" class="chip" data-cli-tool="access" title="agy 执行操作前是否询问你" hidden><svg viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6l-8-3z"/></svg><span></span></button>
      <button type="button" class="chip" data-cli-tool="model" title="在 CLI 里打开 /model（会先清空当前输入的那一行）"><svg viewBox="0 0 24 24"><path d="M12 3 3 8l9 5 9-5-9-5z"/><path d="m3 13 9 5 9-5"/></svg>模型</button>
      <button type="button" class="chip" data-cli-tool="quota" title="在 CLI 里打开它自己的额度页（会先清空当前输入的那一行）"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 8 8h-8z"/></svg>额度</button>
      <button type="button" class="chip" data-cli-tool="help" title="原生 CLI 帮助：按键、命令、断线、开通"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01"/></svg>帮助</button>
    </footer>
    <input type="file" id="nativeCliFile" multiple hidden>`;
  center.appendChild(view);


  // ---------- state ----------
  let shown = false;              // the open conversation is a CLI chat
  // 派遣单聊「终端」: the dispatch record whose taken-over step this view shows ({ sessionId, provider, taskId, stepId }).
  let stepView = null;
  const firstTasks = new Map();   // chatId -> the task given on the start page, until it is in the CLI
  let current = null;             // { key, provider, projectId, chatId, state, mode, cwd, error }
  // 完全自动: agy acts without asking. Each chat keeps its own choice (session.full); the start page's is for new chats.
  const isFull = () => A.store.get('agyFull', false) === true;
  const modeOf = (conv) => (conv.provider === 'antigravity' && conv.session?.full && !conv.step ? 'full' : 'write');
  const FULL_NOTE = 'agy 会直接执行所有操作，不再逐次询问：包括修改和删除这台电脑上的文件、在这台电脑上运行命令。出错时可能无法恢复，请先备份重要文件。';
  async function setFull(on) {
    if (on && !isFull() && !await ask('新对话使用「完全自动」？', FULL_NOTE + '\n\n这个选择会记住，用于之后新建的 agy 对话；已有的对话不变。', '打开完全自动')) return false;
    A.store.set('agyFull', on);
    return true;
  }
  // In the page, not window.confirm: on Windows Electron's own box can leave the text fields without the keyboard.
  function ask(title, text, okLabel) {
    return new Promise((resolve) => {
      const dialog = document.createElement('dialog');
      dialog.className = 'orchestrator-dialog ask-dialog';
      dialog.innerHTML = '<form method="dialog"><h2></h2><p></p><footer><button class="btn" value="no" autofocus>取消</button><button class="btn primary" value="ok"></button></footer></form>';
      dialog.querySelector('h2').textContent = title;
      dialog.querySelector('p').textContent = text;
      dialog.querySelector('[value="ok"]').textContent = okLabel;
      dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue === 'ok'); });
      document.body.append(dialog);
      dialog.showModal();
    });
  }
  // The CLI takes the keyboard only when nobody is typing elsewhere: a refresh must not move a half-typed search,
  // chat name or dialog answer into the CLI.
  function focusTerm() {
    const at = document.activeElement;
    if (at?.closest?.('#nativeCli, input, textarea, select, [contenteditable="true"]') || document.querySelector('dialog[open]')) return;
    term?.focus();
  }
  let term = null;
  let fit = null;
  const opening = new Set();      // chatIds currently opening over SSH
  let receiptTimer = null;
  let lastOutput = Infinity;      // when the shown CLI last drew something
  const autoStarted = new Set();  // CLI chats started on opening during this run (a stopped one is not restarted)

  // ---------- the CLI chats themselves (kept here; they have no thread on VPS2 the sidebar could list) ----------
  // The list is saved as the union of what is shown and what was saved before: a chat leaves it only when it is
  // deleted. (Saving only what was shown lost every chat on an update: the window opened the project and started a
  // new chat before the saved ones were put back, and that one-chat list replaced the saved one.)
  const KEY = 'agentdesk.cliChats';
  const forgotten = new Set();
  let fileChats = [];
  const local = () => { try { const list = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(list) ? list : []; } catch { return []; } };
  const saved = () => {
    const seen = new Set();
    return [...local(), ...fileChats].filter((chat) => chat && typeof chat.id === 'string' && !forgotten.has(chat.id) &&
      !seen.has(chat.id) && seen.add(chat.id));
  };
  const save = () => {
    const shownChats = A.D.sessions.filter((s) => s.surface === 'cli')
      .map(({ id, project, agent, title, created, full }) => ({ id, project, agent, title, created, ...(full && { full: true }) }));
    const ids = new Set(shownChats.map((chat) => chat.id));
    const list = [...shownChats, ...saved().filter((chat) => !ids.has(chat.id))].slice(0, 100);
    try { localStorage.setItem(KEY, JSON.stringify(list)); } catch {}
    fileChats = list;
    api.saveChats?.(list)?.catch?.(() => {});
  };
  const rel = (at) => {
    const minutes = Math.round((Date.now() - (at || Date.now())) / 60000);
    return minutes < 1 ? '刚刚' : minutes < 60 ? minutes + ' 分钟前' : minutes < 1440 ? Math.round(minutes / 60) + ' 小时前' : Math.round(minutes / 1440) + ' 天前';
  };
  const asSession = (chat) => ({ id: chat.id, project: chat.project, agent: chat.agent, surface: 'cli', title: chat.title || CLI_NAMES[chat.agent] || 'CLI',
    created: chat.created, full: chat.full === true, status: 'idle', time: rel(chat.created), items: [], live: true, diffs: [], term: [] });
  // The sidebar list is rebuilt from VPS2 threads now and then; the CLI chats are put back after each rebuild.
  function restore() {
    let added = false;
    for (const chat of saved()) {
      if (A.D.sessions.some((s) => s.id === chat.id) || !A.proj(chat.project)) continue;
      A.D.sessions.push(asSession(chat));
      added = true;
    }
    if (added) A.renderSidebar?.();
  }
  // first: what the start page was given ({ title, prompt, files }). It goes into the CLI once that is ready for it.
  function create(project, agent, id = 'C' + crypto.randomUUID(), first = null) {
    restore();
    if (A.D.sessions.some(s => s.id === id)) { A.openSession(id); return; }
    const chat = { id, project, agent, title: first?.title || CLI_NAMES[agent] || 'CLI', created: Date.now(), full: agent === 'antigravity' && isFull() };
    if (first?.prompt || first?.files?.length) firstTasks.set(id, { prompt: first.prompt || '', files: first.files || [], since: Date.now() });
    A.D.sessions.unshift(asSession(chat));
    save();
    A.openSession(chat.id);
  }
  async function remove(s) {
    if (!await ask(`删除「${s.title}」？`, 'CLI 会结束，这个对话的记录也不再保留。', '删除') || !A.D.sessions.includes(s)) return;
    let ended = true;
    await call('forget', { provider: agentOf(s), projectId: A.proj(s.project)?.id, chatId: s.id }).catch(() => { ended = false; });
    try { localStorage.removeItem('cli-handoff:' + s.id); localStorage.removeItem('cli-handoff-ack:' + s.id); } catch {}
    forgotten.add(s.id);
    firstTasks.delete(s.id);
    A.D.sessions.splice(A.D.sessions.indexOf(s), 1);
    save();
    if (A.state.active === s.id) {
      const next = A.D.sessions.find((x) => x.live && !x.agentThread);
      if (next) A.openSession(next.id); else if (window.AgentDeskHome) window.AgentDeskHome.open(s.project); else A.newDirect(s.project, s.agent);
    } else A.renderAll();
    A.toast(ended ? '已删除会话' : '已从列表删除，但没连上服务器：它的 CLI 可能还在运行，无人连接约 2 小时后会自行结束');
  }

  const call = async (op, fields) => {
    const answer = await api.call(op, fields);
    if (!answer?.ok) throw new Error(answer?.error || 'tui_failed');
    return answer.value;
  };

  function conversation() {
    if (stepView && A.state.active === stepView.sessionId && !A.state.group) {
      return { provider: stepView.provider, projectId: 'step', name: '', chatId: stepView.taskId + '~' + stepView.stepId,
        session: A.sess(stepView.sessionId), step: stepView };
    }
    const s = A.sess(A.state.active);
    if (!s?.live || s.surface !== 'cli' || A.state.group) return null;
    const project = A.proj(s.project);
    return { provider: agentOf(s), projectId: project?.id, name: project?.name || 'project', chatId: s.id, session: s };
  }

  // Always dark (like the CLIs' own terminals): the official TUIs are designed for a dark screen. The colours are
  // the .native-cli block's own (styles.css), whatever AgentDesk's theme is.
  function theme() {
    const css = getComputedStyle(view.querySelector('.native-cli-body'));
    const color = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
    // Transparent: the glass of the .native-cli block shows behind the text (allowTransparency below).
    const background = '#00000000';
    return {
      background, foreground: color('--text', '#e5e8ed'), cursor: color('--accent', '#67d4be'), cursorAccent: color('--main', '#15171b'),
      selectionBackground: '#67d4be44', black: '#232a30', brightBlack: '#6c7a85', red: '#f07c8f', brightRed: '#ff9aab',
      green: '#7bceaa', brightGreen: '#9be0c0', yellow: '#edbf72', brightYellow: '#f6d394', blue: '#78b8ed', brightBlue: '#9dccf5',
      magenta: '#c8a1ef', brightMagenta: '#dbbff7', cyan: '#78cad6', brightCyan: '#9cdbe4', white: '#dce3e6', brightWhite: '#ffffff',
    };
  }

  function copySelection() {
    const text = term?.getSelection();
    if (!text) return false;
    navigator.clipboard?.writeText(text).catch(() => {});
    term.clearSelection();
    return true;
  }

  // Web addresses the CLI prints as plain text, also when the terminal wrapped them over several rows.
  function linksAt(row) {
    const buffer = term.buffer.active;
    let first = row - 1;
    while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
    let text = '';
    const at = [];                                   // where each character stands (wide ones take two columns)
    for (let y = first; y === first || buffer.getLine(y)?.isWrapped; y++) {
      const line = buffer.getLine(y);
      if (!line || y - first > 40) break;
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x);
        if (!cell?.getWidth()) continue;
        for (const unit of (cell.getChars() || ' ').split('')) { text += unit; at.push({ x: x + 1, y: y + 1 }); }
      }
    }
    return [...text.matchAll(/https?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/g)].map((found) => {
      const url = found[0].replace(/[.,;:!?'")\]]+$/, '');
      return { text: url, range: { start: at[found.index], end: at[found.index + url.length - 1] }, activate: () => window.open(url) };
    }).filter(({ range }) => range.start.y <= row && row <= range.end.y);
  }

  function ensureTerm() {
    if (term) return term;
    term = new window.Terminal({
      cursorBlink: true, scrollback: 10000, allowProposedApi: true, convertEol: false, allowTransparency: true,
      fontSize: mac ? 13 : 14, lineHeight: 1.1,
      fontFamily: mac ? '"SF Mono", Menlo, Monaco, "PingFang SC", monospace' : '"Cascadia Mono", "Cascadia Code", Consolas, "Microsoft YaHei UI", monospace',
      macOptionIsMeta: true, macOptionClickForcesSelection: true, rightClickSelectsWord: mac, altClickMovesCursor: false,
      theme: theme(), linkHandler: { activate: (event, uri) => { if (/^https?:\/\//i.test(uri)) window.open(uri); } },
    });
    const FitAddon = window.FitAddon?.FitAddon;
    if (FitAddon) { fit = new FitAddon(); term.loadAddon(fit); }
    term.open($('#nativeCliScreen'));
    // Keys as this computer's own terminal handles them.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const key = event.key.toLowerCase();
      if (mac) {
        if (event.metaKey && key === 'c') { copySelection(); return false; }
        if (event.metaKey && key === 'v') return false;            // the browser pastes (text or image, below)
        if (event.metaKey && key === 'k') { term.clear(); return false; }
        if (event.metaKey) return false;                            // other ⌘ shortcuts belong to AgentDesk
      } else {
        if (event.ctrlKey && event.shiftKey && key === 'c') { copySelection(); return false; }
        if (event.ctrlKey && !event.shiftKey && key === 'c' && term.hasSelection()) { copySelection(); return false; }
        if (event.ctrlKey && key === 'v') return false;             // the browser pastes (text or image, below)
      }
      // Shift+Enter: a new line in the prompt (Ctrl+J), as the CLIs document for terminals without key reporting.
      if (key === 'enter' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        send('\n');
        return false;
      }
      return true;
    });
    term.onData((data) => send(data));
    term.onBinary((data) => send(data));
    term.onResize(({ cols, rows }) => { if (current?.state === 'ready') call('resize', { key: current.key, cols, rows }).catch(() => {}); });
    term.onBell(() => tell('需要你看一下'));
    term.registerLinkProvider({ provideLinks: (row, done) => done(linksAt(row)) });
    term.onTitleChange((title) => { $('#nativeCliWhere').title = title; });
    new ResizeObserver(() => refit()).observe($('#nativeCliScreen'));
    return term;
  }

  function send(data) {
    if (current?.state !== 'ready') return;
    call('input', { key: current.key, data }).catch(() => {});
  }
  // Typing into one particular CLI (the one an action started in), whichever conversation is open by then.
  const sendTo = (key, data) => call('input', { key, data });

  function refit() {
    if (!shown || !fit) return;
    try { fit.fit(); } catch {}
  }

  const readAck = (chatId) => {
    try { const v = JSON.parse(localStorage.getItem('cli-handoff-ack:' + chatId) || 'null'); return v && typeof v === 'object' ? v : null; }
    catch { return null; }
  };
  const saveAck = (chatId, receipt) => {
    const ack = { tokens: receipt.tokens, seconds: receipt.seconds };
    try { localStorage.setItem('cli-handoff-ack:' + chatId, JSON.stringify(ack)); } catch {}
    return ack;
  };
  const ackToastText = (ack) => '已确认收到 · 约 ' + (ack.tokens ?? 0) + ' tokens' + (Number.isFinite(ack.seconds) ? ' · ' + Math.round(ack.seconds) + ' 秒' : '');

  function watchReceipt(conv) {
    clearTimeout(receiptTimer);
    receiptTimer = null;
    if (!conv || !localStorage.getItem('cli-handoff:' + conv.chatId) || readAck(conv.chatId)) return;
    // About three and a half minutes in all: not confirmed by then, the handoff goes to the repair assistant.
    const delays = [3500, 5000, 6000, 8000, 10000, 12000, 15000, 20000, 30000, 30000, 30000, 30000];
    let step = 0;
    const targetId = conv.chatId;
    const fields = { provider: conv.provider, chatId: targetId, projectId: conv.projectId };
    const tick = async () => {
      if (conversation()?.chatId !== targetId || readAck(targetId)) return;
      try {
        const receipt = await call('handoff-status', fields);
        if (receipt?.state === 'acked') {
          const ack = saveAck(targetId, receipt);
          if (conversation()?.chatId === targetId) { render(); A.toast(ackToastText(ack)); }
          return;
        }
      } catch {}
      if (step < delays.length && conversation()?.chatId === targetId) {
        receiptTimer = setTimeout(tick, delays[step++]);
      } else if (step >= delays.length && conversation()?.chatId === targetId && !readAck(targetId)) {
        beginRepair(conv, 'handoff_unacked', '');
      }
    };
    receiptTimer = setTimeout(tick, delays[step++]);
  }

  // ---------- automatic repair (0.7.0) ----------
  // A CLI chat that would not open (after AgentDesk's own retries), or a handoff that was not confirmed, goes to the
  // repair assistant on 服务器. Meanwhile the chat shows 「AI 正在修复…」; when the assistant asks, the chat is opened
  // again here and the result goes back. Fixed: it simply continues. Not fixed: a short note and 「重试」. No details.
  const repairs = new Map();      // chatId -> { state: 'repairing' | 'unfixed', reason, conv, retry, polls, timer }
  function beginRepair(conv, reason, error, exitCode) {
    if (!conv || repairs.has(conv.chatId)) return;
    const fields = { reason, chatId: conv.chatId, projectId: conv.projectId, untrusted: String(error || ''), ...(Number.isInteger(exitCode) && { exitCode }) };
    call('incident', fields).then(() => {
      if (repairs.has(conv.chatId)) return;
      repairs.set(conv.chatId, { state: 'repairing', reason, conv, retry: null, polls: 0, timer: null });
      if (conversation()?.chatId === conv.chatId) render();
      pollRepair(conv.chatId);
    }).catch(() => {});             // a VPS2 without the repair assistant: the usual failure card stays
  }
  function pollRepair(chatId) {
    const entry = repairs.get(chatId);
    if (!entry || entry.state !== 'repairing') return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(async () => {
      if (repairs.get(chatId) !== entry) return;
      let status = null;
      try { status = await call('incident-status', { chatId }); } catch {}
      if (repairs.get(chatId) !== entry) return;
      const state = status?.state || 'none';
      // Repairs run one at a time and a report reaches the service within a minute: the chat waits up to 20 minutes
      // for one to start before showing the usual failure again (a VPS2 without the assistant never answers).
      if (state === 'none' && ++entry.polls > 240) { repairs.delete(chatId); refreshIf(chatId); return; }
      if (state === 'retry' && status.retry && status.retry !== entry.retry) {
        entry.retry = status.retry;
        const ok = await retryRepaired(entry).catch(() => false);
        await call('incident-resolved', { chatId, outcome: ok ? 'ok' : 'failed' }).catch(() => {});
      } else if (state === 'fixed') {
        repairs.delete(chatId);
        refreshIf(chatId, true);
        return;
      } else if (state === 'unfixed') {
        entry.state = 'unfixed';
        refreshIf(chatId);
        return;
      }
      pollRepair(chatId);
    }, 5000);
  }
  function refreshIf(chatId, reopen = false) {
    if (conversation()?.chatId !== chatId) return;
    if (reopen && current?.state !== 'ready') attach(); else render();
  }
  // The assistant's retry: the chat opened again (and a handoff's note sent again), then whether it really runs.
  async function retryRepaired(entry) {
    const { conv, reason } = entry;
    const fields = { provider: conv.provider, projectId: conv.projectId, name: conv.name, chatId: conv.chatId };
    const before = await call('status', fields).catch(() => null);
    if (reason.startsWith('handoff_')) {
      try { localStorage.removeItem('cli-handoff-ack:' + conv.chatId); } catch {}
      await call('handoff-resend', { provider: conv.provider, chatId: conv.chatId, projectId: conv.projectId }).catch(() => {});
    }
    if (before?.key && ['ready', 'connecting', 'reconnecting'].includes(before.state)) await call('close', { key: before.key }).catch(() => {});
    await call('open', { ...fields, mode: modeOf(conv), cols: term?.cols || 120, rows: term?.rows || 32 });
    for (let waited = 0; waited < 45000; waited += 1500) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const status = await call('status', fields).catch(() => null);
      if (status?.state === 'ready') {
        if (!reason.startsWith('handoff_')) { if (conversation()?.chatId === conv.chatId) attach(); return true; }
        // A handoff counts as repaired once the new AI confirms it received the note.
        for (let more = 0; more < 90000; more += 5000) {
          const receipt = await call('handoff-status', { provider: conv.provider, chatId: conv.chatId, projectId: conv.projectId }).catch(() => null);
          if (receipt?.state === 'acked') { saveAck(conv.chatId, receipt); if (conversation()?.chatId === conv.chatId) attach(); return true; }
          await new Promise((resolve) => setTimeout(resolve, 5000));
        }
        return false;
      }
      if (['failed', 'disconnected', 'exited', 'not_enabled'].includes(status?.state)) return false;
    }
    return false;
  }
  // The final failure of opening this chat (AgentDesk's own retries are over): reported, unless it is the
  // assistant's own retry failing (that result goes back through incident-resolved instead).
  function openFailed(conv) {
    if (!conv || current?.chatId !== conv.chatId || repairs.has(conv.chatId)) return;
    const handoff = Boolean(localStorage.getItem('cli-handoff:' + conv.chatId));
    beginRepair(conv, handoff ? 'handoff_target_failed' : 'cli_start_failed', current.error, current.exitCode);
  }

  // ---------- rendering ----------
  // 0.9.0 额度接力：当前 AI 额度用完时提醒一次（每个单聊 30 分钟内最多一次），点「转交」交给剩余额度最多的 AI。
  const exhaustedAt = new Map();
  function exhaustedNotice(conv, used) {
    if (used < 100 || Date.now() - (exhaustedAt.get(conv.chatId) || 0) < 30 * 60_000) return;
    exhaustedAt.set(conv.chatId, Date.now());
    A.toast(`${CLI_NAMES[conv.provider] || conv.provider} 的额度已用完。点右上角「转交」，交给剩余额度最多的 AI 接着做（不消耗原 AI 额度）。`, true);
  }
  window.addEventListener('agentdesk:quota', () => { if (conversation()) render(); });
  function render() {
    const conv = conversation();
    view.hidden = !shown;
    center.classList.toggle('cli-mode', shown);
    if (!shown || !conv) return;
    const name = CLI_NAMES[conv.provider];
    const avatar = window.AgentDeskAvatars?.html(conv.provider, { size: 26, still: true }) || '';
    $('#nativeCliAvatar').innerHTML = avatar;
    $('#nativeCliName').textContent = name;
    const project = A.proj(conv.session?.project);
    for (const id of ['nativeCliBack', 'nativeCliHandback']) $('#' + id).hidden = !conv.step;
    for (const id of ['nativeCliUpload', 'nativeCliHandoff', 'nativeCliTools']) $('#' + id).hidden = Boolean(conv.step);
    if (conv.step) return renderStep(conv, name);
    // The CLI always runs on VPS2 (the project is at /work/<name> there); commands on this computer go through pc.
    $('#nativeCliWhere').textContent = project?.name ? `在服务器运行 · /work/${project.name}` : '在服务器运行';
    $('#nativeCliWhere').title = project?.configured ? `项目「${project.name}」登记在这台电脑上；CLI 本身在服务器运行，用 pc 命令在你的电脑上执行。` : 'CLI 在服务器运行。';
    const state = current?.state || 'closed';
    const [dot, label] = STATES[state] || STATES.closed;
    $('#nativeCliState').className = 'native-cli-state ' + dot;
    $('#nativeCliState span:last-child').textContent = state === 'ready'
      ? '已连接' + ({ direct: ' · 直连', backup: ' · 备用线路' }[current.route] || '') + ({ read: ' · 只读', full: ' · 完全自动' }[current.mode] || '') : label;
    const running = ['ready', 'connecting', 'reconnecting'].includes(state);
    const mode = running && current.mode ? current.mode : modeOf(conv);
    const access = view.querySelector('[data-cli-tool="access"]');
    access.hidden = conv.provider !== 'antigravity';
    access.classList.toggle('on', mode === 'full');
    access.setAttribute('aria-pressed', String(mode === 'full'));
    access.querySelector('span').textContent = mode === 'full' ? '完全自动' : '每次询问';
    $('#nativeCliRestart').hidden = !['disconnected', 'exited', 'failed', 'not_enabled'].includes(state);
    $('#nativeCliStop').hidden = !['ready', 'connecting', 'reconnecting'].includes(state);
    const hasHandoff = Boolean(localStorage.getItem('cli-handoff:' + conv.chatId));
    const ack = hasHandoff ? readAck(conv.chatId) : null;
    const receiptBtn = $('#nativeCliReceipt');
    receiptBtn.hidden = !hasHandoff;
    receiptBtn.textContent = ack ? '已确认收到' : '查看交接状态';
    receiptBtn.classList.toggle('acked', Boolean(ack));
    receiptBtn.title = ack ? ackToastText(ack) : '检查目标 CLI 是否收到交接说明，未收到可重新发送';
    const usedNow = window.__quotaView?.snapshot?.()?.quotas?.find(q=>q.provider === conv.provider)?.used || 0;
    $('#nativeCliHandoff').classList.toggle('primary', usedNow >= 90);
    exhaustedNotice(conv, usedNow);
    $('#nativeCliUpload').disabled = state !== 'ready';
    const cover = $('#nativeCliCover');
    const card = {
      closed: [`启动 ${name}`, `在服务器上打开官方的 ${name}，工作目录就是这个项目。界面、斜杠命令、模型切换和批准提示都和直接在终端里用一样。${current?.known ? '会接着上次的对话继续。' : ''}`, `启动 ${name}`],
      failed: ['没有启动成功', explain(current?.error), '重试'],
      disconnected: ['连接中断', `${explain(current?.error) || '和服务器的连接断开了。'}重新连接后会继续上次的对话。`, '重新连接'],
      exited: [`${name} 已退出`, '对话记录保留在服务器上，重新打开会继续。', '重新打开'],
      not_enabled: ['这台电脑还没开通', '服务器没有接受这台电脑的钥匙。点下面的按钮「连接服务器」，用服务器账号登录一次就会自动开通。', '连接服务器'],
    }[state];
    const repair = repairs.get(conv.chatId);
    const shownCard = repair?.state === 'repairing' ? ['AI 正在修复…', '刚才没能正常打开，AgentDesk 正在后台修复，修好后会自动继续。', '']
      : repair?.state === 'unfixed' ? ['暂时没修好，已记录', '可以稍后点「重试」再打开。', '重试'] : card;
    cover.classList.toggle('repairing', repair?.state === 'repairing');
    $('#nativeCliStart').hidden = !shownCard?.[2];
    if (shownCard !== card) {
      cover.hidden = false;
      $('#nativeCliCardAvatar').innerHTML = window.AgentDeskAvatars?.html(conv.provider, { size: 56, still: true }) || '';
      $('#nativeCliCardTitle').textContent = shownCard[0];
      $('#nativeCliCardText').textContent = shownCard[1];
      $('#nativeCliStart').textContent = shownCard[2];
      return;
    }
    cover.hidden = !card || opening.has(conv.chatId);
    if (card) {
      $('#nativeCliCardAvatar').innerHTML = window.AgentDeskAvatars?.html(conv.provider, { size: 56, still: true }) || '';
      $('#nativeCliCardTitle').textContent = card[0];
      $('#nativeCliCardText').textContent = card[1] || '';
      $('#nativeCliStart').textContent = card[2];
    }
    if (state === 'ready') requestAnimationFrame(() => { refit(); focusTerm(); });
  }

  // A taken-over group step: the member's own CLI and conversation; 交还 hands it back, 回到过程 keeps it connected.
  function renderStep(conv, name) {
    $('#nativeCliName').textContent = '接管 · ' + name;
    $('#nativeCliWhere').textContent = `群聊任务 #${conv.step.taskId.slice(0, 8)} 的这一步 · 在服务器运行`;
    $('#nativeCliWhere').title = '成员的这一步已暂停，你在它的同一个会话里接着做；做完点「交还给主控继续」，成员会接着把这一步做完。';
    const state = current?.state || 'closed';
    const [dot, label] = STATES[state] || STATES.closed;
    $('#nativeCliState').className = 'native-cli-state ' + dot;
    $('#nativeCliState span:last-child').textContent = state === 'exited' ? '已退出' : label;
    $('#nativeCliRestart').hidden = !['disconnected', 'exited', 'failed'].includes(state);
    $('#nativeCliStop').hidden = true;
    $('#nativeCliReceipt').hidden = true;
    const card = {
      closed: [`接管 ${name}`, '成员的这一步会暂停，你在它的官方界面里接着这个会话做。做完点上方「交还给主控继续」。', '打开终端'],
      failed: ['没能打开终端', explain(current?.error), '重试'],
      disconnected: ['连接中断', `${explain(current?.error) || '和服务器的连接断开了。'}重新连接后接着同一个会话。`, '重新连接'],
      exited: [`${name} 已退出`, '这一步仍在你手里。可以重新打开继续，或点「交还给主控继续」。', '重新打开'],
      not_enabled: ['这台电脑还没开通原生 CLI', '接管终端用的是原生 CLI 的钥匙，请先开通。', ''],
    }[state];
    const cover = $('#nativeCliCover');
    cover.classList.remove('repairing');
    cover.hidden = !card || opening.has(conv.chatId);
    if (card) {
      $('#nativeCliCardAvatar').innerHTML = window.AgentDeskAvatars?.html(conv.provider, { size: 56, still: true }) || '';
      $('#nativeCliCardTitle').textContent = card[0];
      $('#nativeCliCardText').textContent = card[1] || '';
      $('#nativeCliStart').textContent = card[2];
      $('#nativeCliStart').hidden = !card[2];
    }
    if (state === 'ready') requestAnimationFrame(() => { refit(); focusTerm(); });
  }

  function openStep({ sessionId, provider, taskId, stepId }) {
    if (!CLI_NAMES[provider]) return;
    stepView = { sessionId, provider, taskId, stepId };
    autoStarted.delete(taskId + '~' + stepId);   // clicking 「终端」 opens it again even after it was ended
    lastKey = undefined;
    if (A.state.active !== sessionId) A.openSession(sessionId);
  }

  // Taking over and handing back both go over the native CLI's own SSH entry on VPS2 (agentdesk-cli.js `step` and
  // `step-handback`), which knows this computer by its key: not through the local bridge, whose copy may be older.
  async function handback(target) {
    // The terminal first: its CLI must not stay in the conversation the step goes on with (VPS2 ends it too).
    const key = target.provider + ':step:' + target.taskId + '~' + target.stepId;
    await call('close', { key }).catch(() => {});
    await call('step-handback', { taskId: target.taskId, stepId: target.stepId });
    if (stepView?.taskId === target.taskId && stepView?.stepId === target.stepId) { stepView = null; current = null; lastKey = undefined; }
    window.__agentThreads?.refresh?.();
    A.renderAll();
  }
  $('#nativeCliHandback').addEventListener('click', async () => {
    const conv = conversation();
    if (!conv?.step) return;
    const button = $('#nativeCliHandback');
    button.disabled = true;
    try {
      await handback(conv.step);
      A.toast('已交还，成员在同一个会话里接着做这一步');
    } catch (error) {
      A.toast('没能交还：' + explain(error));
    } finally { button.disabled = false; }
  });
  $('#nativeCliBack').addEventListener('click', () => { stepView = null; A.renderAll(); });

  // ---------- actions ----------
  async function attach() {
    const conv = conversation();
    if (!conv) { clearTimeout(receiptTimer); current = null; render(); return; }
    const targetId = conv.chatId;
    try {
      const status = await call('status', { provider: conv.provider, projectId: conv.projectId, name: conv.name, chatId: conv.chatId });
      if (conversation()?.chatId !== targetId) return;
      if (status.state === 'no_project') { current = { state: 'failed', error: '原生 CLI 需要一个本机项目：请先为这个单聊选择项目文件夹（项目「···」→ 本机文件夹）。' }; render(); return; }
      const same = current?.key === status.key;
      current = { ...status, provider: conv.provider, projectId: conv.projectId, chatId: conv.chatId };
      ensureTerm();
      if (!same) {
        term.reset();
        if (status.replay?.length) term.write(status.replay instanceof Uint8Array ? status.replay : new Uint8Array(status.replay));
      }
      render();
      if (status.state === 'ready') { nudge(); if (!conv.step) watchReceipt(conv); }
      // Opening a CLI chat starts its CLI (continuing its conversation), once per run: one the person ended stays ended.
      else if (['closed', 'disconnected'].includes(status.state) && !autoStarted.has(targetId) && !opening.has(targetId)) {
        start();
      }
    } catch (error) {
      if (conversation()?.chatId !== targetId) return;
      current = { state: 'failed', error: error.message };
      render();
    }
  }

  // Makes the CLI redraw for this window's size (after switching back, or after a replay).
  function nudge() {
    refit();
    if (!term || current?.state !== 'ready') return;
    const { cols, rows } = term;
    const { key } = current;   // another chat may be open when the second one goes out
    call('resize', { key, cols: Math.max(10, cols - 1), rows }).catch(() => {});
    setTimeout(() => call('resize', { key, cols, rows }).catch(() => {}), 80);
  }

  async function start() {
    const conv = conversation();
    if (!conv || opening.has(conv.chatId)) return;
    const targetId = conv.chatId;
    opening.add(targetId);
    autoStarted.add(targetId);
    ensureTerm();
    term.reset();
    refit();
    current = { ...(current || {}), chatId: targetId, provider: conv.provider, projectId: conv.projectId, state: 'connecting', mode: modeOf(conv), error: null };
    render();
    try {
      const value = await call('open', { provider: conv.provider, projectId: conv.projectId, name: conv.name, chatId: targetId, mode: current.mode, cols: term.cols, rows: term.rows,
        ...(conv.step && { taskId: conv.step.taskId, stepId: conv.step.stepId }) });
      if (conversation()?.chatId !== targetId) return;
      current = { ...current, ...value };
      if (value.replay?.length) term.write(value.replay instanceof Uint8Array ? value.replay : new Uint8Array(value.replay));
    } catch (error) {
      if (conversation()?.chatId !== targetId) return;
      current = { ...current, state: 'failed', error: error.message };
    } finally { opening.delete(targetId); }
    if (conversation()?.chatId !== targetId) return;
    render();
    if (current.state === 'ready') { focusTerm(); nudge(); if (!conv.step) { watchReceipt(conv); flushUploads(); } }
    else if (current.state === 'failed' && !conv.step) openFailed(conv);
    // open can return while the connection is still being made; the files then go up on the 'ready' event.
    else if (!['connecting', 'reconnecting'].includes(current.state) && waitingUploads.delete(targetId)) A.toast('CLI 没有连上，等待上传的文件已取消');
  }

  // The mode is given to agy when it starts: a running one is restarted and continues its conversation.
  async function switchAccess() {
    const conv = conversation();
    if (conv?.provider !== 'antigravity' || conv.step || opening.has(conv.chatId)) return;
    const running = () => ['ready', 'connecting', 'reconnecting'].includes(current?.state);
    const next = !((running() && current.mode ? current.mode : modeOf(conv)) === 'full');
    const restart = running() ? '\n\nagy 会重新打开并接着现在的对话。它正在做的这一步会中断，输入框里没发送的文字会丢失。' : '';
    const sure = next ? await ask('这个对话改为「完全自动」？', FULL_NOTE + restart, '打开完全自动')
      : !restart || await ask('这个对话改为「每次询问」？', 'agy 执行操作前会先问你。' + restart, '切换');
    if (!sure || conversation()?.chatId !== conv.chatId || opening.has(conv.chatId)) return;
    if (running()) {
      const { key } = current;
      try { await call('close', { key }); }
      catch (error) { A.toast('没能切换：' + explain(error)); return; }
    }
    conv.session.full = next;
    save();
    if (conversation()?.chatId !== conv.chatId) return;   // opened in the new mode when the person comes back
    if (restart) await start(); else render();
    A.toast(next ? '这个对话已改为完全自动' : '这个对话已改为每次询问');
  }

  async function stop() {
    if (!current?.key) return;
    const { key } = current;
    if (!await ask('结束这个 CLI？', '对话记录会保留，下次打开时继续。', '结束')) return;
    let answer;
    try { answer = await call('close', { key }); }
    catch (error) { A.toast('没能结束 CLI：' + explain(error) + '。它可能仍在运行，请稍后再点「结束」。'); return; }
    // The connection is closed; VPS2 did not confirm the stop, so say when the CLI there ends by itself.
    if (answer?.stopped === false) A.toast('已断开连接，但服务器没有确认 CLI 已结束；它会在约 30 秒内随断线自行结束。');
    if (current?.key !== key) return;
    current = { ...current, state: 'closed' };
    render();
  }


  // Files wait here while their CLI is still connecting, and go up once it is ready (chatId -> File[]).
  const waitingUploads = new Map();
  // Everything about the target is fixed when the files are given: switching to another chat while they are read
  // or uploaded must not send them to that chat's project or type their paths into its prompt.
  async function upload(files) {
    if (!files?.length || !current) return;
    const conv = conversation();
    if (!conv || current.chatId !== conv.chatId) return;
    if (['connecting', 'reconnecting'].includes(current.state)) {
      waitingUploads.set(conv.chatId, [...(waitingUploads.get(conv.chatId) || []), ...files]);
      A.toast(`CLI 还在连接，连上后自动上传 ${files.length} 个文件`);
      return;
    }
    if (current.state !== 'ready') { A.toast('CLI 没有连接，文件没有上传；连上后再拖入或粘贴'); return; }
    const target = { key: current.key, projectId: current.projectId, name: A.proj(conv.session.project)?.name || 'project', chatId: conv.chatId };
    const paths = [];
    for (const file of files) {
      if (file.size > 25 * 1024 * 1024) { A.toast(`${file.name} 超过 25 MB，没有上传`); continue; }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const name = file.name && file.name !== 'image.png' ? file.name : `paste-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.${(file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`;
        paths.push(await call('upload', { projectId: target.projectId, name: target.name, fileName: name, bytes }));
      } catch (error) { A.toast('上传失败：' + explain(error)); }
    }
    if (!paths.length) return;
    // Typed into the prompt like a dragged file in a terminal: the CLI picks the paths up (images are attached).
    const text = paths.map((item) => (/\s/.test(item) ? `"${item}"` : item)).join(' ') + ' ';
    try {
      await sendTo(target.key, text);
      if (conversation()?.chatId !== target.chatId) A.toast(`已上传 ${paths.length} 个文件，路径填进了原来那个 CLI 会话`);
    } catch (error) {
      A.toast(`已上传到服务器，但没能把路径填进 CLI（${explain(error)}）：${paths.join(' ')}`);
    }
    if (conversation()?.chatId === target.chatId) term?.focus();
  }
  function flushUploads() {
    const conv = conversation();
    const files = conv && current?.state === 'ready' && current.chatId === conv.chatId && waitingUploads.get(conv.chatId);
    if (!files) return;
    waitingUploads.delete(conv.chatId);
    upload(files);
  }

  // ---------- the first task from the start page ----------
  // It is typed into the CLI's prompt, never sent: the person presses Enter. A CLI that is still signing in or asks
  // whether the folder is trusted would take the text for an answer, so it waits until that is over.
  const screenText = () => {
    if (!term) return '';
    const buffer = term.buffer.active;
    let text = '';
    for (let row = 0; row < term.rows; row++) text += (buffer.getLine(buffer.baseY + row)?.translateToString(true) || '') + '\n';
    return text;
  };
  const firstTask = () => { const conv = conversation(); return conv && !conv.step ? firstTasks.get(conv.chatId) : null; };
  function renderFirst() {
    const task = firstTask();
    $('#nativeCliFirst').hidden = !task;
    if (!task) return;
    const text = task.files.length ? '正在准备附件和任务…'
      : task.tried ? '没能确认任务已填进 CLI。看一下输入框，没有的话点「现在填入」或「复制」。'
        : current?.state === 'ready' && window.AgentDeskFirstTask.busyScreen(screenText())
          ? '请先在下面完成登录或确认信任文件夹，之后会自动填入你的任务。' : 'CLI 准备好后，会把你的任务填进输入框。';
    if ($('#nativeCliFirstText').textContent !== text) $('#nativeCliFirstText').textContent = text;
    $('#nativeCliFirstFill').disabled = current?.state !== 'ready';
  }
  async function fillFirst(manual) {
    const conv = conversation();
    const task = firstTask();
    if (!task || task.filling || current?.state !== 'ready' || current.chatId !== conv.chatId) return;
    task.filling = true;
    const key = current.key;
    try {
      if (task.files.length) { const files = task.files; task.files = []; await upload(files); }
      if (!task.prompt) { firstTasks.delete(conv.chatId); return; }
      await sendTo(key, window.AgentDeskFirstTask.pasteText(task.prompt, term.modes.bracketedPasteMode));
      await new Promise((resolve) => setTimeout(resolve, 900));
      if (conversation()?.chatId !== conv.chatId) { task.tried = true; return; }
      if (manual || window.AgentDeskFirstTask.shows(screenText(), task.prompt)) {
        firstTasks.delete(conv.chatId);
        A.toast('任务已填好，按 Enter 发送');
        term?.focus();
      } else task.tried = true;
    } catch (error) { task.tried = true; A.toast('没能填入任务：' + explain(error)); }
    finally { task.filling = false; renderFirst(); }
  }
  setInterval(() => {
    const task = firstTask();
    renderFirst();
    if (!task || task.tried || task.filling || current?.state !== 'ready') return;
    if (window.AgentDeskFirstTask.mayFill({ screen: screenText(), quietMs: Date.now() - lastOutput, bracketed: term?.modes.bracketedPasteMode })) fillFirst(false);
  }, 400);
  $('#nativeCliFirstFill').addEventListener('click', () => fillFirst(true));
  $('#nativeCliFirstClose').addEventListener('click', () => { firstTasks.delete(conversation()?.chatId); renderFirst(); term?.focus(); });
  $('#nativeCliFirstCopy').addEventListener('click', async () => {
    const task = firstTask();
    if (!task) return;
    try { await navigator.clipboard.writeText(task.prompt); A.toast('已复制任务'); } catch { A.toast('没能复制'); }
  });

  // ---------- events ----------
  // Keys typed into the CLI are the CLI's: AgentDesk's own Ctrl shortcuts (B, J, K, N, Shift+L…) must not also fire.
  // Ctrl+Tab still switches conversations.
  $('#nativeCliScreen').addEventListener('keydown', (event) => {
    if (!(event.ctrlKey && event.key === 'Tab')) event.stopPropagation();
  });
  $('#nativeCliStart').addEventListener('click', async () => {
    const shown = conversation();
    if (shown && repairs.get(shown.chatId)?.state === 'unfixed') { repairs.delete(shown.chatId); start(); return; }
    if (current?.state !== 'not_enabled') { start(); return; }
    if (window.AgentDeskSetup) { window.AgentDeskSetup.open(); return; }
    try { await navigator.clipboard.writeText(await call('key')); A.toast('公钥已复制，发给管理员开通即可'); }
    catch (error) { A.toast('没能复制公钥：' + explain(error)); }
  });
  $('#nativeCliHelp').addEventListener('click', () => window.AgentDeskNativeCliHelp?.open());
  const USAGE_COMMANDS = { codex: '/status' };      // the others: /usage
  $('#nativeCliTools').addEventListener('click', (event) => {
    const tool = event.target.closest('[data-cli-tool]')?.dataset.cliTool;
    if (tool === 'upload') $('#nativeCliFile').click();
    else if (tool === 'help') window.AgentDeskNativeCliHelp?.open();
    else if (tool === 'access') switchAccess();
    else if (tool === 'terminal') window.AgentDeskTerminal?.show(true);
    else if (tool === 'model' || tool === 'quota') {
      const command = tool === 'model' ? '/model' : USAGE_COMMANDS[current?.provider] || '/usage';
      if (current?.state !== 'ready') { A.toast('CLI 还没连上'); return; }
      // All three go to the CLI the button was pressed in, even if another chat is opened meanwhile.
      const key = current.key;
      const typed = (async () => {
        await sendTo(key, '\x15');                     // Ctrl+U: the line being typed goes first
        await new Promise((resolve) => setTimeout(resolve, 60));
        await sendTo(key, command);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await sendTo(key, '\r');
      })();
      typed.catch((error) => A.toast(`没能打开 ${command}：` + explain(error)));
      term?.focus();
    }
  });
  $('#nativeCliReceipt').addEventListener('click', async () => {
    const conv = conversation();
    if (!conv || opening.has(conv.chatId)) return;
    const cached = readAck(conv.chatId);
    if (cached) { A.toast(ackToastText(cached)); return; }
    const fields = {provider:conv.provider,chatId:conv.chatId,projectId:conv.projectId};
    try {
      const receipt = await call('handoff-status',fields);
      if (receipt.state === 'acked') {
        const ack = saveAck(conv.chatId, receipt);
        render();
        A.toast(ackToastText(ack));
        return;
      }
      if (receipt.state !== 'launched') { A.toast('交接已准备好，等待目标 CLI 启动'); return; }
      if (!window.confirm('尚未从目标会话确认收到。重新打开这个 CLI，再发送一次交接说明？')) return;
      try { localStorage.removeItem('cli-handoff-ack:' + conv.chatId); } catch {}
      const key = current?.chatId === conv.chatId ? current.key : null;
      await call('handoff-resend',fields);
      // Reopen only the conversation the resend was for: if another chat is open by now, leave its CLI alone.
      if (conversation()?.chatId !== conv.chatId || (current?.key && current.key !== key)) {
        A.toast('交接说明已重新准备；回到那个会话后点「重新连接」即可发送');
        return;
      }
      if (key) await call('close',{key});
      if (conversation()?.chatId === conv.chatId) await start();
    } catch (error) { A.toast(explain(error)); }
  });
  let transferring = false;
  $('#nativeCliHandoff').addEventListener('click', async () => {
    const conv = conversation();
    if (!conv || transferring || document.querySelector('#nativeHandoffDialog')) return;
    const dialog = document.createElement('dialog');
    dialog.id = 'nativeHandoffDialog';
    dialog.innerHTML = `<form method="dialog" class="handoff-form">
      <header class="handoff-head"><h2>转交单聊</h2><button type="button" class="qv-close" data-handoff-close aria-label="关闭">×</button></header>
      <p class="handoff-desc">结束当前 CLI，把交接说明和同一项目交给另一个 AI。</p>
      <div class="handoff-fields">
        <label><span>接手的 AI</span><select name="to"></select></label>
        <label><span>模型</span><select name="model"></select></label>
        <label><span>思考程度</span><select name="effort"></select></label>
      </div>
      <p class="handoff-status" role="status"></p>
      <footer class="handoff-actions"><button type="button" class="btn" data-handoff-close>取消</button><button type="submit" class="btn primary" value="ok">确认转交</button></footer></form>`;
    document.body.append(dialog);
    const form = dialog.querySelector('form');
    const { to, model, effort } = form.elements;
    const submit = form.querySelector('[value="ok"]');
    const status = form.querySelector('[role="status"]');
    submit.disabled = true;
    dialog.addEventListener('click', (event) => {
      if (!transferring && (event.target === dialog || event.target.closest('[data-handoff-close]'))) dialog.close();
    });
    dialog.addEventListener('close', () => {
      for (const floating of dialog.querySelectorAll('#toast, .upload-panel')) document.body.append(floating);
      dialog.remove();
    }, {once:true});
    dialog.showModal();
    const quota = await window.__quotaView?.latest?.();
    if (!dialog.open) return;
    const used = p => quota?.quotas?.find(q => q.provider === p)?.used;
    const remainLabel = u => Number.isFinite(u) ? ' · 剩余 ' + Math.max(0, Math.round((100 - u) * 10) / 10) + '%' : '';
    const roles = Object.keys(CLI_NAMES).filter(p => p !== conv.provider).sort((a,b) => (used(a) ?? 101) - (used(b) ?? 101));
    for (const p of roles) to.add(new Option(CLI_NAMES[p] + remainLabel(used(p)),p));
    function syncWarning() {
      const exhausted = Number.isFinite(used(to.value)) && used(to.value) >= 100;
      status.textContent = exhausted ? '提示：所选 AI 当前额度显示剩余 0%，启动后可能立即受限。' : '';
      status.classList.toggle('warn', exhausted);
    }
    function options() {
      model.replaceChildren(new Option('CLI 默认模型','-'));
      for (const [id,profile] of Object.entries(quota?.models?.[to.value]?.models || {})) model.add(new Option(profile.label || id,id));
      efforts();
      syncWarning();
    }
    function efforts() {
      effort.replaceChildren(new Option('默认','-'));
      const levels = quota?.models?.[to.value]?.models?.[model.value]?.efforts || (to.value === 'claude' ? ['low','medium','high','max'] : ['low','medium','high','xhigh']);
      for (const value of levels) if (['low','medium','high','xhigh','max'].includes(value)) effort.add(new Option(value,value));
    }
    to.onchange = options; model.onchange = efforts; options(); submit.disabled = false;
    const target = 'C' + crypto.randomUUID();
    form.onsubmit = async event => {
      event.preventDefault();
      if (event.submitter && event.submitter !== submit) return;
      if (transferring) return;
      if (Number.isFinite(used(to.value)) && used(to.value) >= 100) {
        if (!window.confirm(`${CLI_NAMES[to.value]} 当前剩余额度为 0%，转交后可能无法回复。确定仍要转交吗？`)) return;
      }
      transferring = true; submit.disabled = true;
      const agent = to.value;
      const chosenModel = model.value;
      const chosenEffort = effort.value;
      for (const el of form.elements) el.disabled = true;
      dialog.oncancel = e => e.preventDefault();
      status.classList.remove('warn');
      status.textContent = '正在保存原会话并准备交接说明…';
      try {
        const reply = await call('handoff',{ provider:conv.provider,chatId:conv.chatId,projectId:conv.projectId,to:agent,target,
          model:chosenModel,effort:chosenEffort });
        localStorage.setItem('cli-handoff:'+reply.chatId,reply.id);
        dialog.close(); create(conv.session.project,agent,reply.chatId);
      } catch(error) {
        status.textContent = explain(error);
        for (const el of form.elements) el.disabled = false;
        dialog.oncancel = null;
      } finally { transferring = false; }
    };
  });
  $('#nativeCliRestart').addEventListener('click', start);
  $('#nativeCliStop').addEventListener('click', stop);
  $('#nativeCliUpload').addEventListener('click', () => $('#nativeCliFile').click());
  $('#nativeCliFile').addEventListener('change', (event) => { upload([...event.target.files]); event.target.value = ''; });
  // Images pasted from the clipboard go up as files (the CLI on VPS2 cannot read this computer's clipboard).
  $('#nativeCliScreen').addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files || [])];
    // Word and Excel put a picture of the text next to the text: the text is what was meant.
    if (!files.length || event.clipboardData.getData('text/plain')) return;
    event.preventDefault();
    event.stopPropagation();
    upload(files);
  }, true);
  const body = view.querySelector('.native-cli-body');
  let dragDepth = 0;
  body.addEventListener('dragenter', (event) => { if (event.dataTransfer?.types?.includes('Files')) { dragDepth++; $('#nativeCliDrop').hidden = false; event.preventDefault(); } });
  body.addEventListener('dragover', (event) => { if (event.dataTransfer?.types?.includes('Files')) { event.preventDefault(); event.stopPropagation(); } });
  body.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#nativeCliDrop').hidden = true; } });
  const hideDrop = () => { dragDepth = 0; $('#nativeCliDrop').hidden = true; };
  body.addEventListener('drop', (event) => {
    hideDrop();
    const files = [...(event.dataTransfer?.files || [])];
    if (!files.length) return;
    event.preventDefault();
    event.stopPropagation();
    // 0.8.6: the CLI sees this whole computer under its own paths, so a dropped file is typed as its path (like dragging
    // into Terminal) instead of being copied to VPS2. Shift while dropping, or a file without a path, still uploads.
    const paths = event.shiftKey ? [] : window.desk?.files?.pathsOf?.(files) || [];
    const typeable = paths.length === files.length && paths.every((item) => item && (mac ? item.startsWith('/') : /^[A-Za-z]:[\\/]/.test(item)));
    if (current?.computer && typeable) { typePaths(paths); return; }
    upload(files);
  });
  async function typePaths(paths) {
    if (!current || current.state !== 'ready') { A.toast('CLI 没有连接，连上后再拖入'); return; }
    const shown = paths.map((item) => !mac ? '/' + item[0].toLowerCase() + item.slice(2).replace(/\\/g, '/') : item);
    const text = shown.map((item) => (/[\s'"]/.test(item) ? `'${item.replace(/'/g, `'\\''`)}'` : item)).join(' ') + ' ';
    try { await sendTo(current.key, text); } catch (error) { A.toast('没能把路径填进 CLI：' + explain(error)); }
    term?.focus();
  }
  // A drag that ends anywhere else (outside the window, Esc) must not leave the cover up.
  for (const type of ['drop', 'dragend']) window.addEventListener(type, hideDrop, true);

  // A system notification, only while the person is in another program.
  function tell(what) {
    if (what && !document.hasFocus()) window.desk?.notify?.(CLI_NAMES[current?.provider] || 'CLI', `${conversation()?.session?.title || ''}：${what}`);
  }

  api.onEvent((event) => {
    if (!current || event.key !== current.key) return;
    if (event.type === 'data') {
      lastOutput = Date.now();
      ensureTerm().write(event.data instanceof Uint8Array ? event.data : new Uint8Array(event.data));
      return;
    }
    if (event.type === 'state') {
      const was = current.state;
      current = { ...current, ...event };
      if (event.state === 'exited' && was === 'ready') term?.write('\r\n\x1b[2m[CLI 已退出]\x1b[0m\r\n');
      render();
      const stepConv = Boolean(conversation()?.step);
      if (event.state === 'ready' && !stepConv) { watchReceipt(conversation()); flushUploads(); }
      // A failed start (also right after a first line of output), or a connection that never came back.
      if (!stepConv && (event.state === 'failed' || (event.state === 'disconnected' && was !== 'ready'))) openFailed(conversation());
      if (event.state !== 'ready' && was === 'ready') tell(STATES[event.state]?.[1]);
    }
  });

  // Follow the open conversation: a CLI chat shows its CLI; any other chat shows the usual conversation.
  let lastKey;
  let lastTitles = '';
  setInterval(() => {
    restore();
    const titles = A.D.sessions.filter((s) => s.surface === 'cli').map((s) => s.id + s.title).join('|');
    if (titles !== lastTitles) { lastTitles = titles; save(); }
    const conv = conversation();
    const viewKey = conv ? conv.chatId : null;
    if (viewKey === lastKey) return;
    lastKey = viewKey;
    lastOutput = Infinity;
    shown = Boolean(conv);
    current = null;
    render();
    if (shown) attach();
  }, 400);
  restore();
  // The durable copy (cli-chats.json): chats this window's storage no longer has come back from it.
  Promise.resolve(api.chats?.()).then((list) => {
    if (!Array.isArray(list)) return;
    fileChats = list;
    restore();
    save();
  }).catch(() => {});
  new MutationObserver(() => { if (term) term.options.theme = theme(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-skin', 'style'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (term) term.options.theme = theme(); });
  window.AgentDeskNativeCli = { isFull, setFull, create, remove, start, restore, openStep, handback, stepOpen: (sessionId) => stepView?.sessionId === sessionId };
})();
