// 真实连接：VPS 上的 Codex（app-server）+ 本机 Windows 工作区
(() => {
  const A = window.__desk;
  if (!A || !A.LIVE) return;
  const { D, state, $, esc, svg, store, sess, toast, pet, setBusy } = A;
  const cx = window.desk.codex, rm = window.desk.remote, wsApi = window.desk.ws, skApi = window.desk.skills, fileApi = window.desk.files;
  const chatApi = window.desk.chat;
  const isMac = window.desk.platform === 'darwin';
  const agentName = A.agentName;
  const CHAT_AGENTS = ['claude', 'grok', 'antigravity'];
  let localRoot = '';
  let workspaceRevision = 0;

  let cfg = { workspace: undefined, projectId: undefined };
  let ready = false;
  let conn = {};
  const chatStatus = Object.fromEntries(CHAT_AGENTS.map((agent) => [agent, { agent, state: 'idle', detail: '' }]));
  const agentOf = (s) => (CHAT_AGENTS.includes(s?.agent) ? s.agent : 'codex');
  const isChat = (s) => !!(s && s.live && agentOf(s) !== 'codex');
  const chatAgentApi = (agent) => ({
    request: (method, params) => chatApi.request(agent, method, params),
    respond: (id, result, error) => chatApi.respond(agent, id, result, error),
    reconnect: () => chatApi.reconnect(agent),
    wake: () => chatApi.wake(agent),
    status: () => chatApi.status(agent),
  });
  const apiFor = (agent) => (agent === 'codex' || !CHAT_AGENTS.includes(agent)
    ? { request: cx.request, respond: cx.respond, reconnect: () => rm.reconnect(), wake: () => rm.wake(), status: () => rm.status() }
    : chatAgentApi(agent));
  const byThread = new Map();
  const W = { access: null, tree: [], treeTruncated: false, changes: null, diffCache: new Map(), open: new Set(), collapsedDirs: new Set(store.get('collapsedDirs', [])), sel: null, preview: null };
  let skills = { cloud: [], local: [] };
  const startingTurns = new WeakSet();
  let usage = null;
  let usageOffline = false;   // Codex 连接断开：额度直接显示离线，不再显示断开前的旧数

  /* ---------- 工具函数 ---------- */
  function md(text) {
    const parts = String(text || '').split(/```[^\n]*\n?/);
    return parts.map((p, i) => {
      if (i % 2) return `<pre class="mono">${esc(p.replace(/\n$/, ''))}</pre>`;
      return p.split(/\n{2,}/).map((blk) => {
        const lines = blk.split('\n').filter((l) => l.trim() !== '');
        if (!lines.length) return '';
        const inl = (l) => esc(l).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
          .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank">$1</a>');
        const h = /^(#{1,4})\s+(.*)$/.exec(lines[0]);
        if (h && lines.length === 1) return `<h${Math.min(6, h[1].length + 2)}>${inl(h[2])}</h${Math.min(6, h[1].length + 2)}>`;
        // Mixed blocks: plain lines become a paragraph; "- " / "1. " items become a list, and indented lines right
        // after an item are its continuation (e.g. a finding followed by "  问题：…" / "  建议：…").
        const item = /^\s*([-*]|\d+\.)\s+/;
        const out = [];
        for (const l of lines) {
          const last = out.at(-1);
          if (item.test(l)) {
            const ol = /^\s*\d+\./.test(l);
            if (last?.list === (ol ? 'ol' : 'ul')) last.items.push([l.replace(item, '')]);
            else out.push({ list: ol ? 'ol' : 'ul', items: [[l.replace(item, '')]] });
          } else if (last?.list && /^\s+\S/.test(l)) last.items.at(-1).push(l.trim());
          else if (last && !last.list) last.lines.push(l);
          else out.push({ lines: [l] });
        }
        return out.map((part) => part.list
          ? `<${part.list}>${part.items.map((rows) => `<li>${rows.map(inl).join('<br>')}</li>`).join('')}</${part.list}>`
          : `<p>${part.lines.map(inl).join('<br>')}</p>`).join('');
      }).join('');
    }).join('');
  }
  const rel = (ts) => {
    if (!ts) return '';
    const ms = ts < 1e12 ? ts * 1000 : ts; const d = (Date.now() - ms) / 1000;
    if (d < 90) return '刚刚'; if (d < 3600) return Math.round(d / 60) + ' 分钟';
    if (d < 86400) return Math.round(d / 3600) + ' 小时'; if (d < 172800) return '昨天';
    return Math.round(d / 86400) + ' 天前';
  };
  const winPath = (r) => isMac ? localRoot + '/' + r : localRoot + '\\' + String(r).replace(/\//g, '\\');
  function rootOf(s = sess(state.active)) {
    return (s?.live && s.localRoot) || A.proj(s?.project)?.localRoot || localRoot;
  }
  const pathFor = (s, r) => isMac ? rootOf(s) + '/' + r : rootOf(s) + '\\' + String(r).replace(/\//g, '\\');
  let rafPending = false;
  function render() { if (rafPending) return; rafPending = true; requestAnimationFrame(() => { rafPending = false; A.renderAll(); }); }
  const isActive = (s) => s && s.id === state.active;
  function sysNote(s, text, err) { s.items.push({ t: 'assist', html: `<p class="${err ? 'err-note' : 'sys-note'}">${esc(text)}</p>` }); }
  function newSession(extra = {}) {
    const session = { id: 'L' + Date.now() + Math.random().toString(36).slice(2, 6), project: 'live', agent: 'codex', title: '新会话', status: 'idle', time: '刚刚', items: [], live: true, term: [], diffs: [], ...extra };
    if (!session.mode) session.mode = window.AgentDeskAccess.newSessionMode(store);
    return session;
  }

  /* ---------- 连接 ---------- */
  async function ensureReady(s = sess(state.active)) {
    const agent = agentOf(s);
    if (agent !== 'codex') {
      const current = await chatApi.status(agent);
      if (current.ok && current.state === 'ready') return true;
      toast(`正在连接 VPS 上的 ${agentName(agent)}…`);
      const ok = await chatApi.wake(agent);
      const st = await chatApi.status(agent);
      if (!(ok && st.ok && st.state === 'ready')) {
        toast(`${agentName(agent)} 暂时连不上${st.detail ? '：' + st.detail : '，请看状态栏的连接详情'}`);
        return false;
      }
      return true;
    }
    const current = await rm.status();
    if (ready && current.codex === 'ready') return true;
    // Nothing connects before the server is confirmed (or before the sign-in): say what to do, not "cannot connect".
    if (current.started === false) {
      toast('还没有连接服务器：请先完成设置向导（工作区 → 运行设置向导）或登录。');
      return false;
    }
    if (current.codex !== 'ready') ready = false;
    toast('正在连接 VPS 上的 Codex…');
    const ok = await rm.wake();
    // Handshake can take up to ~30s; keep polling until renderer ready matches main status.
    for (let i = 0; i < 100 && ok && !ready; i++) await new Promise((r) => setTimeout(r, 100));
    const st = await rm.status();
    if (!(ready && st.codex === 'ready')) {
      toast('Codex 暂时连不上，请看状态栏的连接详情');
      return false;
    }
    return true;
  }
  async function waitLoaded(s) {
    for (let i = 0; i < 200 && s.loading; i++) await new Promise((r) => setTimeout(r, 50));
  }
  async function resumeThread(s, params = {}) {
    let last = { ok: false, error: '未知错误' };
    const agent = agentOf(s);
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 300 * attempt));
      if (!(await ensureReady(s))) return { ok: false, error: `${agentName(agent)} 未连接` };
      last = await apiFor(agent).request('thread/resume', { threadId: s.threadId, ...params,
        ...(agent === 'codex' && A.proj(s.project)?.configured && { projectId: s.project }) });
      if (last.ok) { noteThread(s, last.result); return last; }
      if (!/active writer/i.test(last.error || '')) break;
    }
    return last;
  }
  async function subscribe(s) {
    if (!s.threadId || s.subscribed) return true;
    await waitLoaded(s);
    if (s.subscribed) return true;
    const r = await resumeThread(s, { excludeTurns: true });
    if (!r.ok) { toast('恢复会话失败：' + r.error); s.resumeError = r.error; return false; }
    s.resumeError = '';
    s.subscribed = true; byThread.set(s.threadId, s); return true;
  }

  function activeAgent() {
    if (state.group) return 'codex';
    const s = sess(state.active);
    return s?.live ? agentOf(s) : 'codex';
  }

  function renderConn(st) {
    conn = st || conn;
    const el = $('#sbConn'); if (!el) return;
    const agent = activeAgent();
    let label, dot, title, key;
    if (agent !== 'codex') {
      const cs = chatStatus[agent] || { state: 'idle', detail: '' };
      const sleeping = cs.state === 'sleeping';
      const ok = cs.state === 'ready';
      const bad = cs.state === 'error' || cs.state === 'retry';
      const via = cs.route?.route === 'jump' ? '（VPS1 跳板）' : '';
      label = sleeping ? `${agentName(agent)} 已休眠（输入时唤醒）`
        : ok ? `${agentName(agent)} 已连接${via}`
        : cs.state === 'connecting' ? `正在连接 ${agentName(agent)}…${via}`
        : cs.state === 'retry' ? (cs.detail || '连接已断开，正在自动重连')
        : bad ? (cs.detail || '连接失败，点击重新连接') : `${agentName(agent)} 未连接`;
      dot = ok ? 'ok' : sleeping ? '' : bad ? 'err' : 'wait';
      title = `单聊通道：${cs.state || 'idle'}${cs.route?.route === 'jump' ? ' · VPS1 跳板' : ''}${cs.detail ? '\n' + cs.detail : ''}\n点击${sleeping ? '立即唤醒' : '重新连接'}`;
    } else {
      const s = conn;
      const sleeping = s.codex === 'sleeping';
      const ok = s.codex === 'ready' && ['up', 'external'].includes(s.tunnel) && ['running', 'external'].includes(s.sshd);
      const bad = /denied|missing|failed|error/.test((s.sshd || '') + (s.codex || ''));
      const retrying = s.codex === 'retry' || s.tunnel === 'retry';
      const via = s.route?.route === 'jump' ? '（VPS1 跳板）' : '';
      label = sleeping ? 'Codex 已休眠（输入时唤醒）'
        : ok ? `${isMac ? 'Codex SSH 已连接' : 'Windows 开发机已连接'}${via}`
        : s.codex === 'ready' ? `Codex 已连接 · 隧道重连中${via}`
        : retrying ? (s.detail || '连接已断开，正在自动重连')
        : bad ? (s.detail || '连接失败，点击重新连接') : '正在连接…';
      dot = ok ? 'ok' : sleeping ? '' : bad ? 'err' : 'wait';
      title = `${s.route?.route === 'jump' ? '线路：VPS1 跳板  ·  ' : ''}sshd：${s.sshd}  ·  隧道：${s.tunnel}  ·  Codex：${s.codex}${s.detail ? '\n' + s.detail : ''}\n点击${sleeping ? '立即唤醒' : '重新连接'}`;
    }
    key = agent + '|' + label + '|' + title;
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    el.innerHTML = `<span class="dot ${dot}"></span>${label}`;
    el.title = title;
    A.renderSidebar();
  }

  const localCommandLabel = (run) => ({
    running: '运行中', cancelling: '正在停止', cancelled: '已停止', timed_out: '超时', completed: '完成',
    failed: '失败',
  }[run.state] || '结果待确认') + (Number.isInteger(run.code) ? ' · 退出码 ' + run.code : '');
  const localCommandOutput = (run) => [run.truncated ? '… 仅显示最近的输出 …' : '', run.stdout,
    run.stderr && '[stderr]\n' + run.stderr,
    ['unknown', 'cancelled', 'timed_out'].includes(run.state) ? '' : run.error].filter(Boolean).join('\n');

  function updateLocalCommand(s, run) {
    const item = s.items.find((it) => it.t === 'localCommand' && it.run.id === run.id);
    if (item && item.run.sequence >= run.sequence) return;
    if (item) item.run = run;
    else {
      const tool = run.itemId && findItem(s, run.itemId);
      if (tool?.t === 'tool') Object.assign(tool, { t: 'localCommand', run });
      else s.items.push({ t: 'localCommand', itemId: run.itemId, run });
    }
    render();
  }

  async function restoreLocalCommands(s) {
    if (!s.threadId || !window.desk.localCommands) return;
    try {
      for (const run of await window.desk.localCommands.list(agentOf(s), s.threadId)) updateLocalCommand(s, run);
    } catch { /* live updates can still arrive */ }
  }

  /* ---------- 时间线条目 ---------- */
  function chipsHtml(chips) {
    return chips && chips.length ? `<div class="chips">${chips.map((c) => `<span class="chip-tag ${c.kind || ''}" title="${esc(c.title || '')}">${esc(c.label)}</span>`).join('')}</div>` : '';
  }
  function itemHtml(it, idx) {
    if (it.t === 'user' && (it.chips || it.steer)) {
      return `<div class="msg-user">${it.steer ? '<span class="steer-tag">插话</span>' : ''}${esc(it.text)}${chipsHtml(it.chips)}</div>`;
    }
    if (it.t === 'reason') {
      const head = it.done ? `已思考${it.secs ? ' ' + it.secs + ' 秒' : ''}` : '思考中…';
      const first = (it.text || '').split('\n').find((l) => l.trim()) || '';
      return `<div class="tool reason ${it.open ? 'open' : ''}" data-idx="${idx}">
        <div class="tool-head">${svg('chev').replace('<svg', '<svg class="chev"')}<span class="tool-ic">${svg('spark')}</span>
          <span class="tool-kind">${head}</span><span class="tool-arg">${esc(first.replace(/\*\*/g, '').slice(0, 90))}</span></div>
        <div class="tool-body reason-body">${md(it.text) || '<p class="sys-note">（没有思考摘要）</p>'}</div></div>`;
    }
    if (it.t === 'localCommand') {
      const { run } = it;
      const label = localCommandLabel(run);
      return `<div class="checkpoint-card"><div class="cp-head">${svg('term')}<span>本机 · ${esc(run.name)}</span><span class="grow"></span>
        <span class="cp-state">${esc(label)}</span>${run.state === 'running' ? `<button type="button" class="cp-undo" data-cancel-local-command="${esc(run.id)}">停止命令</button>` : ''}</div>
        <div class="io-label command-cwd">${esc(run.cwd)}</div><pre class="io">${esc(localCommandOutput(run) || (run.state === 'running' ? '等待输出…' : '没有输出'))}</pre></div>`;
    }
    if (it.t === 'checkpoint') {
      // What this turn changed on this computer, with a one-click undo (checkpoints.js in the main process).
      const name = (f) => f.path.split(/[\\/]/).pop();
      const verb = (f) => f.created ? '新建' : { write: '修改', mkdir: '新建', copy: '复制到', move: '移动', trash: '移到废纸篓' }[f.action] || '修改';
      const list = it.files.slice(0, 6).map((f) => `<li title="${esc(f.path)}"><span class="cp-verb">${verb(f)}</span>${esc(name(f))}</li>`).join('');
      const more = it.files.length > 6 ? `<li class="cp-more">另有 ${it.files.length - 6} 个</li>` : '';
      const state = it.state === 'undone' ? `<span class="cp-state">已撤销${it.skipped ? ` · ${it.skipped} 个跳过` : ''}</span>`
        : it.state === 'busy' ? '<span class="cp-state">正在撤销…</span>'
        : `<button type="button" class="cp-undo" data-checkpoint-undo="${esc(it.turnId)}" title="把这些文件恢复到本轮开始前的样子；之后又被改过的文件会跳过">撤销本轮</button>`;
      return `<div class="checkpoint-card${it.state === 'undone' ? ' undone' : ''}"><div class="cp-head">${svg('file')}<span>本轮改动本机 ${it.files.length} 个文件</span><span class="grow"></span>${state}</div><ul class="cp-files">${list}${more}</ul></div>`;
    }
    if (it.t === 'plan') {
      const done = it.steps.filter((x) => x.status === 'completed').length;
      return `<div class="plan-card"><div class="plan-title">${svg('term')}<span>计划</span><span class="grow"></span><span class="plan-count">${done}/${it.steps.length}</span></div>
        ${it.explanation ? `<div class="plan-exp">${esc(it.explanation)}</div>` : ''}
        <ol class="plan-steps">${it.steps.map((x) => `<li class="${x.status}"><span class="ps-dot"></span><span>${esc(x.step)}</span></li>`).join('')}</ol></div>`;
    }
    return null;
  }

  function toolFromItem(item) {
    if (item.type === 'commandExecution') {
      const cmd = Array.isArray(item.command) ? item.command.join(' ') : String(item.command || '');
      return { kind: '运行命令（VPS）', icon: 'term', arg: cmd, input: cmd };
    }
    if (item.type === 'mcpToolCall') {
      const a = item.arguments || {};
      const cmd = a.command || a.path || JSON.stringify(a);
      const win = item.server === 'ssh';
      const local = item.server === 'agentdesk' && typeof item.tool === 'string' && item.tool.startsWith('agentdesk_file_');
      const kind = local ? '本机文件 · ' + item.tool.slice('agentdesk_file_'.length)
        : win ? (item.tool === 'ssh_exec' ? '在 Windows 上运行' : 'Windows · ' + item.tool)
        : `${item.server} · ${item.tool}`;
      return { kind, icon: local ? 'file' : win ? 'term' : 'spark',
        arg: String(cmd).replace(/\s+/g, ' ').slice(0, 140), input: typeof cmd === 'string' ? cmd : JSON.stringify(a, null, 2) };
    }
    if (item.type === 'dynamicToolCall' && typeof item.tool === 'string' && item.tool.startsWith('desktop_')) {
      return { kind: '本机桌面 · ' + item.tool, icon: 'spark', arg: '', input: '' };
    }
    if (item.type === 'dynamicToolCall' && typeof item.tool === 'string' && item.tool.startsWith('windows_file_')) {
      return { kind: '本机文件 · ' + item.tool.slice('windows_file_'.length), icon: 'file', arg: item.arguments?.path || '', input: '' };
    }
    if (item.type === 'dynamicToolCall' && typeof item.tool === 'string' && item.tool.startsWith('agentdesk_file_')) {
      return { kind: '本机文件 · ' + item.tool.slice('agentdesk_file_'.length), icon: 'file', arg: item.arguments?.path || '', input: '' };
    }
    if (item.type === 'sleep') {
      return { kind: '等待', icon: 'spark', arg: item.durationMs != null ? (item.durationMs / 1000).toFixed(1) + 's' : '', input: '' };
    }
    if (item.type === 'fileChange') {
      const ch = item.changes || [];
      return { kind: '编辑文件（VPS）', icon: 'edit', arg: ch.map((c) => c.path).join(', '), input: ch.map((c) => `${c.kind?.type || c.kind || ''} ${c.path}`).join('\n'), link: 'diff' };
    }
    if (item.type === 'webSearch') return { kind: '搜索网页', icon: 'search', arg: item.query || '', input: item.query || '' };
    if (item.type === 'imageView') return { kind: '查看图片', icon: 'file', arg: item.path || '', input: item.path || '' };
    if (item.type === 'contextCompaction') return { kind: '压缩上下文', icon: 'spark', arg: '已压缩较早的对话以节省上下文', input: '' };
    return null;
  }
  function mcpOutput(item) {
    const sc = item.result?.structuredContent;
    if (sc?.commands) return sc.commands.map((c) => `${c.stdout || ''}${c.stderr ? '\n[stderr]\n' + c.stderr : ''}\n[退出码 ${c.exit_code}]`).join('\n');
    const c = item.result?.content;
    if (Array.isArray(c)) return c.map((x) => x.text || '').join('\n');
    return item.error?.message || '';
  }
  const dropThinking = (s) => { s.items = s.items.filter((x) => x.t !== 'thinking'); };
  const thinking = (s, text) => { dropThinking(s); if (s.busy) s.items.push({ t: 'thinking', text }); };
  const findItem = (s, id) => s.items.find((x) => x.itemId === id);

  function userItemFrom(item) {
    const texts = []; const chips = [];
    for (const c of item.content || []) {
      if (c.type === 'text') texts.push(c.text);
      else if (c.type === 'skill') chips.push({ label: '$' + c.name, kind: 'skill', title: c.path });
      else if (c.type === 'localImage' || c.type === 'image') chips.push({ label: '图片 ' + String(c.path || c.url || '').split('/').pop(), kind: 'file', title: c.path || c.url });
      else if (c.type === 'mention') chips.push({ label: '@' + c.name, kind: 'file', title: c.path });
    }
    return { t: 'user', itemId: item.id, text: texts.join('\n'), chips };
  }

  function onItemStarted(s, item) {
    if (item.type === 'userMessage') return;                    // 本地已显示
    if (item.type === 'agentMessage') { if (!findItem(s, item.id)) { dropThinking(s); s.items.push({ t: 'assist', itemId: item.id, text: item.text || '', html: md(item.text || '') }); } return; }
    if (item.type === 'reasoning') { dropThinking(s); s.items.push({ t: 'reason', itemId: item.id, text: '', done: false, t0: Date.now(), part: 0 }); return; }
    const tool = toolFromItem(item);
    if (!tool) return;
    dropThinking(s);
    s.items.push({ t: 'tool', itemId: item.id, ...tool, meta: '运行中…', output: '' });
    pet(s, 'working', 'PreToolUse', { tool_name: item.type === 'mcpToolCall' ? item.tool : 'Bash' });
    if (item.type === 'commandExecution' || (item.type === 'mcpToolCall' && item.tool === 'ssh_exec')) s.term.push(['p', `${item.type === 'commandExecution' ? 'vps' : 'windows'} $ ${tool.input}`]);
  }

  function onItemCompleted(s, item, history) {
    if (item.type === 'userMessage') { if (history) s.items.push(userItemFrom(item)); return; }
    if (item.type === 'agentMessage') {
      const it = findItem(s, item.id);
      if (it) { it.text = item.text; it.html = md(item.text); } else s.items.push({ t: 'assist', itemId: item.id, text: item.text, html: md(item.text || '') });
      return;
    }
    if (item.type === 'plan') { s.items.push({ t: 'assist', itemId: item.id, html: md(item.text || '') }); return; }
    if (item.type === 'reasoning') {
      let it = findItem(s, item.id);
      const sum = (item.summary || []).join('\n\n');
      if (!it) { if (!sum) return; it = { t: 'reason', itemId: item.id }; s.items.push(it); }
      it.done = true; if (sum) it.text = sum;
      if (it.t0) it.secs = Math.max(1, Math.round((Date.now() - it.t0) / 1000));
      if (!it.text) s.items.splice(s.items.indexOf(it), 1);
      if (!history) thinking(s, '思考中');
      return;
    }
    let it = findItem(s, item.id);
    if (it?.t === 'localCommand') return;
    if (!it) { const tool = toolFromItem(item); if (!tool) return; it = { t: 'tool', itemId: item.id, ...tool, output: '' }; s.items.push(it); }
    if (item.type === 'commandExecution') {
      it.output = item.aggregatedOutput || it.output;
      it.meta = `${item.durationMs != null ? (item.durationMs / 1000).toFixed(1) + 's · ' : ''}退出码 ${item.exitCode ?? '—'}`;
      it.err = item.exitCode ? true : item.status === 'failed' || item.status === 'declined';
    } else if (item.type === 'mcpToolCall') {
      it.output = mcpOutput(item);
      const code = item.result?.structuredContent?.commands?.[0]?.exit_code;
      it.err = item.status === 'failed' || (code != null && code !== 0);
      it.meta = item.error?.message === 'user rejected MCP tool call' ? '已拒绝'
        : [item.durationMs != null ? (item.durationMs / 1000).toFixed(1) + 's' : '', code != null ? '退出码 ' + code : ''].filter(Boolean).join(' · ') || item.status;
      if (!history && item.tool === 'ssh_exec') it.output.split('\n').forEach((l) => s.term.push([it.err ? 'e' : '', l]));
      if (!history && (item.server === 'ssh' || item.server === 'agentdesk')) refreshChanges();
    } else if (item.type === 'dynamicToolCall') {
      it.err = item.success === false || item.status === 'failed';
      it.meta = it.err ? '失败' : '完成';
      const text = (item.contentItems || []).find((content) => content.type === 'inputText')?.text;
      if (text) it.output = text;
      if (!history && !it.err) refreshChanges();
    } else if (item.type === 'fileChange') {
      it.output = (item.changes || []).map((c) => c.diff || '').join('\n');
      it.meta = item.status === 'completed' ? '已应用' : item.status;
      it.err = item.status === 'failed' || item.status === 'declined';
    } else { it.meta = '完成'; }
    if (!history) thinking(s, '思考中');
  }

  function updatePlan(s, p) {
    let it = s.items.find((x) => x.t === 'plan' && x.turnId === p.turnId);
    if (!it) { dropThinking(s); it = { t: 'plan', turnId: p.turnId, steps: [] }; s.items.push(it); if (s.busy) s.items.push({ t: 'thinking', text: '执行计划中' }); }
    it.steps = p.plan || []; it.explanation = p.explanation || '';
  }

  /* ---------- 事件 ---------- */
  function onEvent(m) {
    const p = m.params || {};
    if (m.method === 'account/rateLimits/updated') { usage = p.rateLimits || p; usageOffline = false; renderUsage(); A.renderSidebar(); return; }
    if (m.method === 'skills/changed') { loadSkills(); return; }
    // Direct chat v2 notices: MCP fallback (D14), waiting in line (D15/Q6) or behind a CLI upgrade (Q5), status pushes.
    if (m.method === 'agentdesk/fallback') {
      if (m.agent === 'grok' && p.threadId) {
        toast('Grok 使用单聊线路。本机文件通过已授权工具访问，交互终端暂不可用。');
        return;
      }
      toast(`本机原生会话不可用，已改用 MCP 工具（${p.reason || '原因未知'}）：模型自带的读写和 Bash 不能直接作用于本机项目，本机终端与 local_shell 仍可用。`);
      return;
    }
    if (m.method === 'status/updated') { window.dispatchEvent(new CustomEvent('agentdesk-status', { detail: p.items || [] })); return; }
    const s = p.threadId && byThread.get(p.threadId);
    if (s && m.method === 'turn/queued') {
      sysNote(s, p.reason === 'cli_upgrading' ? '该 AI 的 CLI 正在升级，本轮排队，升级完成后自动开始。'
        : `并发已满（全机 6 个、每台设备 4 个），本轮排在第 ${p.position} 位。`);
      if (isActive(s)) A.renderAll();
      return;
    }
    if (s && m.method === 'agentdesk/seatQueued') {
      sysNote(s, `并发已满，本机原生会话排在第 ${p.position} 位。`);
      if (isActive(s)) A.renderAll();
      return;
    }
    if (m.method === 'thread/tokenUsage/updated' && s) {
      s.tokens = p.tokenUsage; if (isActive(s)) renderTokens(s); return;
    }
    if (!s) return;
    switch (m.method) {
      case 'turn/started': s.turnId = p.turn?.id || s.turnId; break;
      case 'item/started': onItemStarted(s, p.item); break;
      case 'item/completed': onItemCompleted(s, p.item); break;
      case 'item/agentMessage/delta': {
        let it = findItem(s, p.itemId);
        if (!it) { dropThinking(s); it = { t: 'assist', itemId: p.itemId, text: '' }; s.items.push(it); }
        it.text += p.delta; it.html = md(it.text);
        break;
      }
      case 'item/reasoning/summaryTextDelta': {
        let it = findItem(s, p.itemId);
        if (!it) { it = { t: 'reason', itemId: p.itemId, text: '', t0: Date.now(), part: 0 }; s.items.push(it); }
        if (p.summaryIndex > (it.part || 0)) { it.text += '\n\n'; it.part = p.summaryIndex; }
        it.text += p.delta; break;
      }
      case 'item/commandExecution/outputDelta': {
        const it = findItem(s, p.itemId); if (it) it.output += p.delta;
        String(p.delta).split('\n').filter(Boolean).forEach((l) => s.term.push(['', l]));
        break;
      }
      case 'item/mcpToolCall/progress': { const it = findItem(s, p.itemId); if (it) it.meta = p.message; break; }
      case 'turn/plan/updated': updatePlan(s, p); break;
      case 'turn/diff/updated': s.diffs = p.diff ? [p.diff] : []; break;
      case 'thread/name/updated': if (p.threadName) s.title = p.threadName; break;
      case 'error': if (!p.willRetry) sysNote(s, `${agentName(m.agent || agentOf(s))} 错误：` + (p.error?.message || JSON.stringify(p.error)), true); break;
      case 'serverRequest/resolved': {
        const it = s.items.find((x) => x.reqId === p.requestId && x.state === 'pending');
        // An approval settled elsewhere counts as approved; a question that nobody here answered is gone.
        if (it) { it.state = it.t === 'question' ? 'expired' : 'approved'; if (it.t === 'question') it.summary = []; }
        break;
      }
      case 'agentdesk/requestExpired': {
        const it = s.items.find((x) => x.t === 'question' && x.reqId === p.requestId && (x.state === 'pending' || x.state === 'sending'));
        if (it) { it.state = 'expired'; it.summary = []; if (s.status === 'waiting') s.status = 'running'; }
        break;
      }
      case 'turn/completed': {
        dropThinking(s);
        const st = p.turn?.status;
        if (st === 'interrupted' && !s.steerQueue?.length && !s.steerInterrupting) sysNote(s, '已停止。');
        if (st === 'failed') sysNote(s, '本轮失败：' + (p.turn?.error?.message || ''), true);
        s.items.forEach((x) => {
          if (x.t === 'approval' && x.state === 'pending') x.state = 'rejected';
          if (x.t === 'question' && (x.state === 'pending' || x.state === 'sending')) { x.state = 'expired'; x.summary = []; }
          if (x.t === 'reason' && !x.done) x.done = true;
        });
        if (st === 'completed' && s.lastTurnMode === 'plan' && !s.steerQueue?.length) offerHandover(s);
        s.busy = false; s.status = st === 'completed' ? 'done' : 'idle'; s.turnId = null; s.time = '刚刚';
        s.steerInterrupting = false;
        if (!isActive(s) && st === 'completed') toast(`「${s.title}」已完成`);
        pet(s, st === 'failed' ? 'error' : 'attention', 'Stop');
        refreshChanges();
        // 插话会先停下正在跑的这一轮；等本轮真正结束后，再把积攒的插话作为下一轮发出去。
        flushSteer(s);
        break;
      }
      default: return;
    }
    render();
  }

  /* ---------- 审批 ---------- */
  function onServerRequest(m) {
    const p = m.params || {};
    const agent = m.agent || 'codex';
    const session = p.threadId && byThread.get(p.threadId);
    if (!m.agent && session?.live && window.__group?.acceptApproval(session.project, m)) return;
    const s = session || (!p.threadId && sess(state.active));
    if (!s || !s.live) {
      try { apiFor(agent).respond(m.id, null, { code: -32603, message: 'no session' }); } catch {}
      return;
    }
    if (m.method === 'item/tool/requestUserInput') {
      const Q = window.AgentDeskQuestions;
      const who = CHAT_AGENTS.includes(p.agent) ? p.agent : agent;
      const questions = Q.normalize(p);
      if (!questions.length) { try { apiFor(agent).respond(m.id, { answers: {} }); } catch {} return; }
      dropThinking(s);
      // origin: the connection that asked (the answer goes back there, whichever chat is open).
      s.items.push({ t: 'question', reqId: m.id, method: m.method, origin: agent, agent: who, source: p.source || who, title: Q.title(who),
        questions, state: 'pending' });
      s.status = 'waiting';
      if (!isActive(s)) toast(`「${s.title}」等待你回答`);
      render(); pet(s, 'notification', 'Notification');
      return;
    }
    const base = { t: 'approval', reqId: m.id, method: m.method, state: 'pending' };
    let card;
    if (m.method === 'item/tool/requestApproval') {
      const tool = String(p.tool || '').replace(/^agentdesk_file_/, '');
      const raw = p.arguments || {};
      const batchPaths = tool === 'write_batch' && Array.isArray(raw.items)
        ? raw.items.map(({ path }) => String(path).replace(/[\r\n]/g, ' ')) : [];
      if (p.tool === 'agentdesk_command_run') {
        card = { ...base, sessionable: false, title: `请求运行本机命令（${agentName(agent)}）`,
          desc: `工作目录 ${p.localCommand?.cwd || s.localRoot || localRoot}`, cmd: p.localCommand?.argv ? JSON.stringify(p.localCommand.argv) : String(raw.name || '') };
      } else card = { ...base, sessionable: true,
        title: batchPaths.length ? `请求批量写入 ${batchPaths.length} 个本机文件（${agentName(agent)}）` : `请求修改本机文件（${agentName(agent)}）`,
        desc: `AI 想在本机（${s.localRoot || localRoot}）上执行：${tool}`,
        cmd: batchPaths.length ? batchPaths.join('\n') : String(raw.path || raw.destination || JSON.stringify(raw, null, 2)).slice(0, 1500) };
    } else if (m.method === 'mcpServer/elicitation/request') {
      const meta = p._meta || {}; const tp = meta.tool_params || {}; const win = p.serverName === 'ssh';
      card = { ...base, sessionable: false,
        title: win ? `请求在 Windows 上执行（${meta.tool_name || 'MCP 工具'}）` : `请求调用 ${p.serverName} · ${meta.tool_name || ''}`,
        desc: win ? `Codex 想通过 SSH 在 Windows 开发机（codexwin，${localRoot}）上执行：` : (p.message || ''),
        cmd: tp.command || tp.path || JSON.stringify(tp, null, 2) || p.message };
    } else if (m.method === 'item/commandExecution/requestApproval' || m.method === 'execCommandApproval') {
      const cmd = Array.isArray(p.command) ? p.command.join(' ') : (p.command || '');
      card = { ...base, title: '请求在 VPS 上运行命令', desc: p.reason || `工作目录：${p.cwd || ''}`, cmd };
    } else if (m.method === 'item/fileChange/requestApproval' || m.method === 'applyPatchApproval') {
      card = { ...base, title: '请求修改文件（VPS）', desc: p.reason || '助手想应用以下改动：', cmd: p.grantRoot || JSON.stringify(p.fileChanges || p.changes || {}, null, 2).slice(0, 2000) };
    } else {
      card = { ...base, sessionable: false, title: '暂不支持的请求：' + m.method, desc: '只能拒绝。', cmd: JSON.stringify(p, null, 2).slice(0, 1500) };
    }
    dropThinking(s);
    // 审批卡放在对应的“运行中”工具卡之前：先请求批准，再显示执行结果（与官方顺序一致）
    let at = -1;
    for (let i = s.items.length - 1; i >= 0; i--) { const x = s.items[i]; if (x.t === 'tool' && x.meta === '运行中…') { at = i; break; } if (x.t === 'user') break; }
    if (at >= 0) s.items.splice(at, 0, card); else s.items.push(card);
    s.status = 'waiting';
    if (!isActive(s)) toast(`「${s.title}」等待审批`);
    render(); pet(s, 'notification', 'Notification');
  }

  function resolve(s, it, ok, remember) {
    let result, error;
    switch (it.method) {
      case 'mcpServer/elicitation/request': result = ok ? { action: 'accept', content: {} } : { action: 'decline', content: null }; break;
      case 'item/commandExecution/requestApproval': case 'item/fileChange/requestApproval': case 'item/tool/requestApproval':
        result = { decision: ok ? (remember ? 'acceptForSession' : 'accept') : 'decline' }; break;
      case 'execCommandApproval': case 'applyPatchApproval':
        result = { decision: ok ? (remember ? 'approved_for_session' : 'approved') : 'denied' }; break;
      default: error = { code: -32601, message: 'unsupported request' };
    }
    it.state = ok ? 'approved' : 'rejected';
    s.status = 'running'; thinking(s, ok ? '执行中' : '继续中');
    A.renderAll(); pet(s, 'working', 'PostToolUse');
    // The answer may no longer reach anyone (the request timed out or the connection dropped): then the chat must
    // not keep showing "执行中" for a turn that is already over.
    Promise.resolve(apiFor(agentOf(s)).respond(it.reqId, result, error)).catch(() => false).then((delivered) => {
      if (delivered !== false) return;
      it.state = 'expired';
      dropThinking(s);
      sysNote(s, '这个请求已经失效（超时或连接已断开），你的选择没有送达。需要的话请重新发送消息。', true);
      if (!s.turnId) { s.busy = false; s.status = 'idle'; } else s.status = 'running';
      A.renderAll();
      toast('审批没有送达：请求已经失效');
    });
  }

  // A question card's answer (or skip). Not an approval: nothing is remembered for the session.
  function answerQuestion(s, it, picks, skip) {
    if (it.state !== 'pending') return false;
    const Q = window.AgentDeskQuestions;
    let result;
    const origin = it.origin || agentOf(s);
    if (skip) result = origin === 'codex' ? { answers: {} } : { answers: {}, cancelled: true };
    else {
      const checked = Q.answer(it.questions, picks);
      if (checked.missing) { it.missing = checked.missing; A.renderAll(); return false; }
      result = { answers: checked.answers };
    }
    it.missing = null;
    it.state = 'sending';
    it.summary = skip ? [] : Q.summary(it.questions, result.answers);
    s.status = 'running'; thinking(s, '继续中');
    A.renderAll(); pet(s, 'working', 'PostToolUse');
    Promise.resolve(apiFor(origin).respond(it.reqId, result)).catch(() => false).then((delivered) => {
      if (delivered === false) {
        it.state = 'expired'; it.summary = [];
        dropThinking(s);
        sysNote(s, '这个问题已经失效（超时或连接已断开），你的回答没有送达。需要的话请重新发送消息。', true);
        if (!s.turnId) { s.busy = false; s.status = 'idle'; } else s.status = 'running';
        toast('回答没有送达：问题已经失效');
      } else if (it.state === 'sending') it.state = skip ? 'skipped' : 'answered';
      A.renderAll();
    });
    return true;
  }

  // After a read-only planning turn: 执行此方案？ (goes to the last writable mode) or keep planning.
  function offerHandover(s) {
    s.items.forEach((x) => { if (x.t === 'handover' && x.state === 'pending') x.state = 'dismissed'; });
    const target = window.AgentDeskAccess.handoverMode(store, { native: !!s.native, locked: !!s.fullAccessLocked });
    const wanted = window.AgentDeskAccess.handoverMode(store, { native: !!s.native });
    const last = [...s.items].reverse().find((x) => x.t === 'assist' && x.itemId && (x.text || x.html));
    // DOMParser: an inert document, so markup from the model never runs while its text is read.
    const plain = String(last?.text || (last?.html ? new DOMParser().parseFromString(last.html, 'text/html').body.textContent : ''))
      .replace(/\s+/g, ' ').trim();
    s.items.push({ t: 'handover', agent: agentOf(s), target, state: 'pending', ephemeral: true, fullAccessNeedsNewChat: wanted !== target,
      excerpt: plain.length > 280 ? plain.slice(0, 280) + '…' : plain });
  }

  async function runHandover(s, it, execute) {
    if (it.state !== 'pending') return;
    if (!execute) { it.state = 'dismissed'; A.renderAll(); return; }
    if (s.busy) { toast('这一轮还没结束'); return; }
    it.state = 'executed';
    A.setMode(s, it.target, 'handover');
    const text = '按上面已确认的方案开始实施。';
    const bubble = { t: 'user', text, chips: [] };
    s.items.push(bubble);
    A.renderAll();
    const sent = await send(s, false, { fromQueue: true, text, policy: modeToPolicy(it.target, s) });
    if (!sent) {
      // Nothing went out (e.g. the chat turned out to be on the old route): offer the card again.
      const at = s.items.indexOf(bubble);
      if (at >= 0) s.items.splice(at, 1);
      it.state = 'pending';
      it.target = window.AgentDeskAccess.handoverMode(store, { native: !!s.native, locked: !!s.fullAccessLocked });
      it.fullAccessNeedsNewChat = it.target !== window.AgentDeskAccess.handoverMode(store, { native: !!s.native });
      A.renderAll();
    }
  }

  /* ---------- 发送 / 插话 / 停止 ---------- */
  // 每步询问 asks for every change and command (Codex: untrusted); 自动编辑 lets file changes through and still asks
  // for commands (Codex: on-request; the chat server: autoApprove 'edits'). A native chat only knows plan and auto.
  function modeToPolicy(mode, s) {
    mode = window.AgentDeskAccess.coerce(mode, !!s?.native, { locked: !!s?.fullAccessLocked, store });
    if (mode === 'auto') return { mode, approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } };
    if (mode === 'plan') return { mode, approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false } };
    const write = { sandbox: 'workspace-write',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } };
    if (mode === 'ask') return { mode, approvalPolicy: isChat(s) ? 'on-request' : 'untrusted', ...write };
    return { mode, approvalPolicy: 'on-request', ...(isChat(s) && { autoApprove: 'edits' }), ...write };
  }

  function noteThread(s, result) {
    if (!result) return;
    if (result.windowsNative === true && !s.native) { s.native = true; s.mode = window.AgentDeskAccess.coerce(s.mode, true); }
    if (result.fullAccessNeedsNewChat === true && !s.native) s.fullAccessLocked = true;
    if (typeof result.model === 'string' && result.model) s.codexModel = result.model;
    if (result.collaborationMode && typeof result.collaborationMode === 'object') s.codexPlanning = result.collaborationMode.mode === 'plan';
  }

  async function buildInput(text, files, projectId) {
    const input = [{ type: 'text', text, text_elements: [] }];
    const chips = [];
    const localSkills = [];
    const names = [...new Set([...text.matchAll(/\$([\w:.\-]+)/g)].map((x) => x[1]))];
    for (const n of names) {
      const local = skills.local.find((k) => k.name === n || k.folder === n);
      const cloud = skills.cloud.find((k) => k.name === n);
      if (cloud && !local) { input.push({ type: 'skill', name: cloud.name, path: cloud.path }); chips.push({ label: '$' + n, kind: 'skill', title: '云端技能' }); }
      else if (local) {
        // 上传要等会话建好：原生单聊的技能装进这个会话自己的 Codex（uploadLocalSkills）。
        localSkills.push(local); chips.push({ label: '$' + n, kind: 'skill local', title: '本地技能（发送时上传到 VPS）' });
      }
    }
    const others = [];
    for (const f of files) {
      if (f.image) input.push({ type: 'localImage', path: f.path });
      else others.push(f);
      chips.push({ label: (f.image ? '图片 ' : '附件 ') + f.name, kind: 'file', title: f.path });
    }
    if (others.length) input[0].text += '\n\n[用户上传的附件，位于 VPS]\n' + others.map((f) => `- ${f.name}: ${f.path}`).join('\n');
    return { input, chips, localSkills };
  }

  // 本机技能在会话建好之后上传：普通会话放到远程工作区，原生单聊装进该会话的 Codex。失败只提示，消息照发。
  async function uploadLocalSkills(list, input, projectId, threadId) {
    for (const local of list || []) {
      toast(`正在上传本地技能 ${local.name}…`);
      const r = await skApi.upload(local, projectId, threadId);
      if (!r.ok) { toast('本地技能上传失败：' + r.error); continue; }
      input.push({ type: 'skill', name: local.name, path: r.path });
    }
  }

  // The box empties the moment a message is sent, even while the link is still connecting or resuming; if the turn
  // then does not start, the text comes back (or into that chat's draft) so it can be sent again.
  const takenInput = new WeakMap();
  function takeInput(s, text) {
    const ta = $('#input');
    if (state.active !== s.id || state.group || ta.value.trim() !== text) return;
    takenInput.set(s, text);
    ta.value = ''; A.autosize();
  }
  function restoreInput(s) {
    const text = takenInput.get(s);
    takenInput.delete(s);
    if (!text) return;
    const ta = $('#input');
    if (state.active === s.id && !state.group) {
      if (!ta.value.trim()) { ta.value = text; A.autosize(); }
    } else if (!s.draft?.trim()) s.draft = text;
  }
  async function send(s, fromButton, options = {}) {
    if (window.__providerDirect?.handles(s)) return window.__providerDirect.send(s, fromButton);
    if (startingTurns.has(s)) return false;
    startingTurns.add(s);
    try {
      const ok = await sendTurn(s, fromButton, options);
      if (!ok) restoreInput(s);
      return ok;
    }
    catch (error) {
      // Any failure while starting the turn (connecting, uploading, the request itself) ends the "thinking" state
      // and says why, instead of leaving the chat stuck or doing nothing.
      restoreInput(s);
      const message = '发送失败：' + (error?.message || String(error));
      if (s.busy && s.items.some((item) => item.t === 'thinking')) return fail(s, message);
      toast(message);
      return false;
    }
    finally { takenInput.delete(s); startingTurns.delete(s); }
  }

  async function sendTurn(s, fromButton, options) {
    const ta = $('#input');
    const fromQueue = options.fromQueue === true;
    const text = fromQueue ? options.text : ta.value.trim();
    const agent = agentOf(s);
    const chat = isChat(s);
    const attachments = fromQueue ? [] : [...(chat ? s.chatAttachments || [] : s.codexAttachments || [])];
    const api = apiFor(agent);
    if (!fromQueue && (s.busy || s.steerFlushing)) {
      if (text) return steer(s, text);
      if (fromButton) return interrupt(s);
      return false;
    }
    if (!text && !attachments.length) return false;
    if (!fromQueue && text.startsWith('/') && runCommand(text)) return false;
    const policy = fromQueue
      ? (options.policy || s.chatPolicy || modeToPolicy(s.mode || $('#modeSelect').value, s))
      : modeToPolicy($('#modeSelect').value, s);
    const { approvalPolicy, sandbox, sandboxPolicy, autoApprove } = policy;
    const turnMode = sandboxPolicy?.type === 'readOnly' ? 'plan' : policy.mode;
    // Snapshot this turn before waking a CLI: the user may switch chats during the handshake.
    const sel = $('#modelSelect');
    const profile = profileFor(s);
    let model = chat ? s.model : undefined;
    if (chat && agent !== 'antigravity' && !Object.hasOwn(profile?.models || {}, model)) model = undefined;
    if (!chat) model = sel.dataset.live ? sel.value : undefined;
    const effort = chat ? (profile?.models?.[model]?.efforts?.includes(s.effort) ? s.effort : undefined)
      : (model && !$('#effortWrap').hidden ? $('#effortSelect').value : undefined);
    const serviceTier = !chat && model ? $('#tierSelect').value || undefined : undefined;
    if (chat) s.chatPolicy = { mode: turnMode, approvalPolicy, sandboxPolicy, autoApprove };
    if (!fromQueue) takeInput(s, text);
    if (!(await ensureReady(s))) return false;
    if (agent === 'antigravity') {
      try {
        const current = await readAntigravityModels(s);
        if (model && !Object.hasOwn(current.models, model)) {
          const note = 'Antigravity 当前账号已不提供 ' + model + '。模型列表已更新，请确认新选择后再发送。';
          sysNote(s, note, true); A.renderAll(); toast(note);
          return false;
        }
        model ||= current.defaultModel || Object.keys(current.models)[0];
      } catch (error) { toast(error.message); return false; }
    }
    const projectId = A.proj(s.project)?.configured ? s.project : undefined;
    const { input, chips, localSkills } = chat
      ? { input: [{ type: 'text', text: text || '请查看随附的文件。', text_elements: [] }],
        chips: fromQueue ? [] : attachments.map(file => ({ label: '附件 ' + file.name, kind: 'file', title: file.name })) }
      : await buildInput(text, attachments, projectId);
    if (s.title === '新会话') s.title = (text || '附件').slice(0, 24);
    if (!fromQueue) s.items.push({ t: 'user', text, chips });
    s.busy = true; s.status = 'running'; s.time = '刚刚';
    s.items.push({ t: 'thinking', text: '思考中' });
    A.renderAll(); pet(s, 'thinking', 'UserPromptSubmit');
    if (sandbox === 'danger-full-access') {
      // A Mac chat is native when VPS2 has the native host (the project is the working folder, commands go through
      // local_shell); otherwise it uses the agentdesk_file_* tools. The note covers both.
      if (isMac) input[0].text += '\n\n[AgentDesk：完全访问本机（macOS）]\n如果你的工作目录就是这台 Mac 上的项目（原生单聊），直接用你自己的读写和搜索工具改项目，命令（git、npm、python、构建、测试）用 local_shell 在 Mac 上运行。否则用 agentdesk_file_* 工具读写 Mac 文件：绝对 POSIX 路径，覆盖已有文件需 overwrite:true，写之前先读取确认。local_shell 有你这个用户的权限（可以 git push），只有 AgentDesk 自己的目录不可访问；不要用 VPS 上的工具改 Mac 文件。';
      if (s.worktree) input[0].text += `\n[独立工作树] 这个会话只在 ${s.worktree.path}（分支 ${s.worktree.branch}）里改文件，不要改原项目目录；用户会在确认后合回 ${s.worktree.baseBranch}。`;
    }
    if (!s.threadId) {
      s.localRoot = s.worktree?.path || A.proj(s.project)?.localRoot || localRoot;
      const params = chat
        ? { projectId, approvalPolicy, sandboxPolicy, model, ...(s.worktree && { worktreeSession: s.worktree.key || s.id }) }
        : { projectId, approvalPolicy, sandbox, approvalsReviewer: 'user', model, ...(s.worktree && { worktreeSession: s.worktree.key || s.id }) };
      const r = await api.request('thread/start', params);
      if (!r.ok) return fail(s, missingFolder(r.error)
        ? `新建会话失败：本机文件夹不存在（${s.localRoot || '项目文件夹'}），可能被移动、改名或删除了。请把它恢复，或在右侧「改动」里点「重新选择文件夹」。`
        : '新建会话失败：' + r.error);
      s.threadId = r.result.thread.id; s.subscribed = true; byThread.set(s.threadId, s); noteThread(s, r.result);
      if (s.worktree && !chat) window.desk.worktrees?.bind(s.worktree.key || s.id, s.threadId);
    } else if (!(await subscribe(s))) return fail(s, '会话恢复失败' + (s.resumeError ? '：' + s.resumeError : ''));
    if (s.fullAccessLocked && sandboxPolicy?.type === 'dangerFullAccess') {
      // Resuming showed this chat is on the old route: 完全访问 would be refused, so say so instead of sending.
      dropThinking(s); s.busy = false; s.status = 'idle';
      if (!fromQueue) { const at = s.items.findLastIndex((x) => x.t === 'user' && x.text === text); if (at >= 0) s.items.splice(at, 1); }   // send() puts it back in the input box
      const fallback = window.AgentDeskAccess.lastSafe(store);
      A.setMode(s, fallback, 'handover', { record: false });   // not the person's choice: the default stays
      if (chat) s.chatPolicy = modeToPolicy(fallback, s);   // queued interjections go out in the allowed mode
      sysNote(s, `这个会话用的是旧线路，不能在原会话里使用完全访问。已改回${{ ask: '每步询问', edit: '自动编辑' }[fallback]}；要完全访问请在该项目新建单聊。`, true);
      A.renderAll();
      return false;
    }
    // Codex 规划: the plan collaboration mode (it also lets Codex ask with request_user_input), and 'default' once to
    // leave it. Sent only then: the field is experimental, ordinary turns keep their settings untouched. Whether the
    // thread is in plan mode comes from Codex itself on resume, so it survives a restart. Not on a native seat,
    // whose developer instructions carry the permission statement; the read-only sandbox stays either way.
    if (!chat && localSkills?.length) await uploadLocalSkills(localSkills, input, projectId, s.threadId);
    const codexModel = model || s.codexModel;
    const planTurn = turnMode === 'plan';
    const collaborationMode = !chat && !s.native && codexModel && (planTurn || s.codexPlanning)
      ? { mode: planTurn ? 'plan' : 'default', settings: { model: codexModel, ...(effort && { reasoning_effort: effort }), developer_instructions: null } }
      : undefined;
    const turnParams = chat
      ? { threadId: s.threadId, input, approvalPolicy, sandboxPolicy, model, effort,
        ...(autoApprove && { autoApprove }), ...(attachments.length && { attachments }) }
      : {
        threadId: s.threadId, input, approvalPolicy, sandboxPolicy, approvalsReviewer: 'user', model, summary: 'auto',
        effort, serviceTier, ...(collaborationMode && { collaborationMode }),
      };
    const r = await api.request('turn/start', turnParams);
    if (!r.ok) return fail(s, '发送失败：' + r.error);
    if (!fromQueue) {
      const key = chat ? 'chatAttachments' : 'codexAttachments';
      s[key] = (s[key] || []).filter(file => !attachments.includes(file));
      if (chat && attachments.length && notice) toast(notice.sent(attachments.length));
      if (s.draft?.trim() === text) s.draft = '';
      if (state.active === s.id) {
        if (ta.value.trim() === text) { ta.value = ''; A.autosize(); }
        if (!state.group) renderAtt();
      }
    }
    s.turnId = r.result.turn.id;
    s.lastTurnMode = turnMode;
    if (collaborationMode) s.codexPlanning = collaborationMode.mode === 'plan';
    return true;
  }
  async function steer(s, text) {
    const ta = $('#input');
    if (isChat(s)) {
      if (state.active === s.id && !state.group) {
        if (ta.value.trim() === text) { ta.value = ''; A.autosize(); }
        s.model = $('#modelSelect').value || s.model;
        s.effort = $('#effortWrap').hidden ? s.effort : ($('#effortSelect').value || s.effort);
        s.chatPolicy = modeToPolicy($('#modeSelect').value, s);
      }
      const item = { t: 'user', text, steer: true, queued: true };
      s.items.push(item);
      s.steerQueue = [...(s.steerQueue || []), { text, item }];
      A.renderAll();
      if (!s.busy) { flushSteer(s); return true; }
      if (s.turnId && !s.steerInterrupting) {
        s.steerInterrupting = true;
        toast(`已插话：${agentName(agentOf(s))} 会停下当前这一轮，带着你的话继续`);
        apiFor(agentOf(s)).request('turn/interrupt', { threadId: s.threadId, turnId: s.turnId }).then((r) => {
          s.steerInterrupting = false;
          if (!r.ok) toast('插话时停止当前回合失败：' + r.error + '，本条会在本轮结束后发送');
          else if (!s.busy) flushSteer(s);
        });
      } else {
        toast(`已插话：${agentName(agentOf(s))} 会在本轮结束后接着处理`);
      }
      return true;
    }
    if (!s.turnId) return false;
    ta.value = ''; A.autosize();
    const r = await cx.request('turn/steer', { threadId: s.threadId, expectedTurnId: s.turnId, input: [{ type: 'text', text, text_elements: [] }] });
    if (!r.ok) { toast('插话失败：' + r.error); ta.value = text; return false; }
    dropThinking(s); s.items.push({ t: 'user', text, steer: true }); s.items.push({ t: 'thinking', text: '已收到补充说明' }); A.renderAll();
    return true;
  }
  // 插话已经把当前轮停下了；等 turn/completed 真正到达后，再把这一批话作为下一轮发出去。
  // 相同会话的多次插话会合并成一条消息，避免连续打断。
  function flushSteer(s) {
    if (!s?.live || !isChat(s) || s.busy || s.steerFlushing || !s.steerQueue?.length) return;
    const batch = s.steerQueue.splice(0);
    const text = batch.map((entry) => entry.text).join('\n\n');
    const policy = s.chatPolicy;
    s.steerFlushing = true;
    s.busy = true; s.status = 'running'; s.time = '刚刚';
    A.renderAll();
    send(s, false, { text, fromQueue: true, policy }).then((ok) => {
      s.steerFlushing = false;
      if (ok) batch.forEach(({ item }) => { if (item) item.queued = false; });
      else {
        s.busy = false;
        if (s.status === 'running') s.status = 'idle';
        s.steerQueue.unshift(...batch);
        toast('插话还没发出，已保留；请稍后再试');
      }
      A.renderAll();
    }).catch(() => {
      s.steerFlushing = false; s.busy = false;
      if (s.status === 'running') s.status = 'idle';
      s.steerQueue.unshift(...batch);
      A.renderAll();
    });
  }
  // Stop always answers: a chat shown as running without a turn to stop (its end was missed) becomes usable again.
  async function interrupt(s) {
    if (!s.threadId || !s.turnId) {
      if (startingTurns.has(s)) { toast('这一轮正在开始，稍后再停止'); return; }
      if (s.busy) fail(s, '已停止：没有找到正在运行的这一轮，已恢复为可输入');
      return;
    }
    const r = await apiFor(agentOf(s)).request('turn/interrupt', { threadId: s.threadId, turnId: s.turnId })
      .catch((error) => ({ ok: false, error: error?.message || String(error) }));
    if (r.ok) return;
    toast('停止失败：' + r.error);
    // The server no longer knows this turn: nothing is running, so the chat must not stay "running".
    if (s.busy && /not[_ ]?found|unknown[_ ]?turn|no[_ ]active[_ ]turn|turn[_ ]?(?:not|already)/i.test(String(r.error))) {
      s.turnId = null;
      fail(s, '已停止：服务端已没有这一轮，已恢复为可输入');
    }
  }
  function fail(s, msg) {
    dropThinking(s); sysNote(s, msg, true);
    s.busy = false; s.status = 'idle'; A.renderAll(); pet(s, 'error', 'Stop');
    return false;
  }

  /* ---------- 斜杠命令 ---------- */
  const COMMANDS = [
    { cmd: '/new', desc: '新建会话' },
    { cmd: '/review', desc: '让 Codex 审查本机工作区里未提交的改动', codexOnly: true },
    { cmd: '/compact', desc: '压缩当前会话的上下文', codexOnly: true },
    { cmd: '/rename', desc: '重命名当前会话（/rename 新名称）' },
    { cmd: '/archive', desc: '归档当前会话' },
    { cmd: '/model', desc: '切换模型和推理强度' },
    { cmd: '/skills', desc: '浏览云端和本地技能', codexOnly: true },
    { cmd: '/status', desc: '查看连接、模型和用量' },
    { cmd: '/reconnect', desc: '重新连接这个 AI 的单聊通道' },
  ];
  function runCommand(text) {
    const [c, ...rest] = text.split(/\s+/); const arg = rest.join(' ').trim();
    const s = sess(state.active);
    const agent = agentOf(s);
    const ta = $('#input'); const clear = () => { ta.value = ''; A.autosize(); };
    if (COMMANDS.find((item) => item.cmd === c)?.codexOnly && agent !== 'codex') {
      clear(); toast(`${agentName(agent)} 单聊不支持 ${c}`); return true;
    }
    switch (c) {
      case '/new': clear(); A.newDirect(undefined, agent); return true;
      case '/review': ta.value = `请审查 ${rootOf(s)} 中尚未提交的改动：先查看本机项目已授权的命令，若可用则读取 git status 和 git diff；也可以用本机文件工具核对改动。按严重程度列出问题、风险和建议，说明未能核对的部分。不要修改任何文件。`; A.autosize(); return false;
      case '/compact': clear(); if (!s?.threadId) { toast('当前会话还没有内容'); return true; }
        ensureReady(s).then((ok) => ok && subscribe(s)).then(() => cx.request('thread/compact/start', { threadId: s.threadId }))
          .then((r) => toast(r?.ok ? '已开始压缩上下文' : '压缩失败：' + (r?.error || ''))); return true;
      case '/rename': clear(); if (arg) renameSession(s, arg); else startRename(s); return true;
      case '/archive': clear(); archiveSession(s); return true;
      case '/model': clear(); $('#modelSelect').focus(); toast(agent === 'codex' ? '在输入框下方切换模型、推理强度和速度' : '在输入框下方切换模型和推理强度'); return true;
      case '/skills': ta.value = '$'; A.autosize(); ta.focus(); openMenu(); return true;
      case '/status': clear(); showStatus(s); return true;
      case '/reconnect': clear();
        if (agent !== 'codex') { chatApi.reconnect(agent); toast(`正在重新连接 ${agentName(agent)}…`); }
        else { rm.reconnect(); toast('正在重新连接…'); }
        return true;
      default: return false;
    }
  }
  function showStatus(s) {
    if (!s) return;
    const agent = agentOf(s);
    if (agent !== 'codex') {
      const cs = chatStatus[agent] || {};
      const via = cs.route?.route === 'jump' ? ' · VPS1 跳板' : '';
      sysNote(s, `连接：${agentName(agent)} 单聊 · ${cs.state || 'idle'}${via}${cs.detail ? '（' + cs.detail + '）' : ''}`);
      const modelText = $('#modelSelect').selectedOptions[0]?.text || '默认';
      const effortText = $('#effortWrap').hidden ? '默认' : ($('#effortSelect').selectedOptions[0]?.text || '默认').replace('推理：', '');
      sysNote(s, `工作区：${rootOf(s) || '未绑定'} · 模型：${modelText} · 推理：${effortText}`);
      sysNote(s, `本机文件：${$('#modeSelect').selectedOptions[0]?.text || '每步询问'} · 修改即时生效`);
      sysNote(s, '连接空闲后会休眠，再次输入时会自动唤醒。');
      A.renderAll();
      return;
    }
    const m = $('#modelSelect');
    const u = usage ? usageText(usage) : '未知';
    sysNote(s, `连接：sshd ${conn.sshd} · 隧道 ${conn.tunnel} · Codex ${conn.codex}${conn.route?.route === 'jump' ? ' · VPS1 跳板' : ''}${conn.detail ? '（' + conn.detail + '）' : ''}`);
    sysNote(s, `模型：${m.selectedOptions[0]?.text || '默认'} · 推理 ${$('#effortSelect').selectedOptions[0]?.text?.replace('推理：', '') || '默认'} · ${$('#tierSelect').selectedOptions[0]?.text || '标准速度'}`);
    sysNote(s, `用量：${u}`);
    sysNote(s, 'Codex 空闲后会自动断开，再次输入时会重新连接。');
    A.renderAll();
  }

  /* ---------- 会话：历史、重命名、归档 ---------- */
  async function loadHistory() {
    const project = cfg.projectId;
    if (!project) return false;
    const r = await cx.request('thread/list', { projectId: project, limit: 40, sortKey: 'updated_at' });
    if (!r.ok || project !== cfg.projectId) return false;
    for (const t of r.result.data || []) {
      if ([...D.sessions].some((x) => x.threadId === t.id)) continue;
      const title = t.name || (t.preview || '').split('\n')[0].slice(0, 30) || '未命名会话';
      D.sessions.push(newSession({ id: 'T' + t.id, project, threadId: t.id, title, time: rel(t.updatedAt || t.recencyAt || t.createdAt), loaded: false, history: true, updatedAt: t.updatedAt }));
    }
    sortSessions(); A.renderAll();
    return true;
  }
  function sortSessions() {
    const live = D.sessions.filter((x) => x.live); const rest = D.sessions.filter((x) => !x.live);
    const fresh = live.filter((x) => !x.history); const hist = live.filter((x) => x.history).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    D.sessions.splice(0, D.sessions.length, ...fresh, ...hist, ...rest);
  }
  async function openHistory(s) {
    if (s.loaded || s.loading) return;
    s.loading = true; A.renderAll();
    try {
      if (!(await ensureReady(s))) return;
      const r = await resumeThread(s);
      if (!r.ok) { sysNote(s, '载入历史失败：' + r.error, true); return; }
      s.items = [];
      for (const turn of r.result.thread.turns || []) {
        for (const item of turn.items || []) {
          try { onItemCompleted(s, item, true); } catch (_) { /* skip malformed history items */ }
        }
        if (turn.status === 'failed') sysNote(s, '这一轮失败了：' + (turn.error?.message || ''), true);
        if (turn.status === 'interrupted') sysNote(s, '已停止。');
      }
      s.loaded = true; s.subscribed = true; byThread.set(s.threadId, s);
      await restoreLocalCommands(s);
    } finally {
      s.loading = false; A.renderAll();
    }
  }
  function onOpen(prevId, id) {
    const prev = sess(prevId);
    if (prev && prev.live && prev.threadId && prev.subscribed && !prev.busy && prevId !== id) {
      const agent = agentOf(prev);
      const connected = agent === 'codex' ? ready : chatStatus[agent]?.state === 'ready';
      if (connected) {
        apiFor(agent).request('thread/unsubscribe', { threadId: prev.threadId });   // 让 VPS 释放不在前台的会话
        prev.subscribed = false;
      }
    }
    const s = sess(id);
    if (isChat(s) && agentOf(s) === 'antigravity') {
      ensureReady(s).then(connected => {
        if (connected) return readAntigravityModels(s);
      }).catch(error => { if (state.active === s.id && !state.group) toast(error.message); });
    }
    if (window.__providerDirect?.handles(s)) return window.__providerDirect.onOpen(s);
    if (s && s.live && s.history && !s.loaded) openHistory(s);
    if (s && s.live) { if (agentOf(s) === 'codex') renderTokens(s); restoreLocalCommands(s); }
    renderConn();
  }
  async function renameSession(s, name) {
    if (!s || !s.live || !name) return;
    s.title = name; A.renderAll();
    if (s.threadId && (await ensureReady(s))) { const r = await apiFor(agentOf(s)).request('thread/name/set', { threadId: s.threadId, name }); if (!r.ok) toast('重命名失败：' + r.error); }
  }
  function startRename(s) {
    const row = document.querySelector(`[data-chat-menu][data-id="${s.id}"] .s-title`); if (!row) return;
    const inp = document.createElement('input'); inp.className = 'rename-input'; inp.value = s.title;
    row.replaceWith(inp); inp.focus(); inp.select();
    const done = (save) => { if (save && inp.value.trim()) renameSession(s, inp.value.trim()); else A.renderAll(); };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); e.stopPropagation(); });
    inp.addEventListener('blur', () => done(true));
  }
  async function archiveSession(s) {
    if (!s || !s.live) return;
    if (s.busy) { toast('会话还在运行，先停止再归档'); return; }
    if (s.threadId) {
      if (!(await ensureReady(s))) return;
      const r = await apiFor(agentOf(s)).request('thread/archive', { threadId: s.threadId });
      if (!r.ok) { toast('归档失败：' + r.error); return; }
      byThread.delete(s.threadId);
    }
    D.sessions.splice(D.sessions.indexOf(s), 1);
    if (state.active === s.id) {
      const next = D.sessions.find((x) => x.live)
        || (D.sessions.unshift(newSession({ project: s.project, agent: agentOf(s) })), D.sessions[0]);
      A.openSession(next.id);
    } else A.renderAll();
    toast('已归档');
  }
  // 删除单聊：主进程先弹出确认，再删除 VPS 上的会话记录和本机的存档、命令、工作树。
  async function deleteSession(s) {
    if (!s || !s.live || s.agentThread) return;
    if (s.surface === 'cli') { await window.AgentDeskNativeCli?.remove(s); return; }
    if (s.busy) { toast('会话还在运行，先停止再删除'); return; }
    const provider = window.__providerDirect?.handles(s);
    const r = await window.desk.sessions.remove({ agent: provider ? 'codex' : agentOf(s), sessionId: s.id, title: s.title,
      ...(!provider && s.threadId && { threadId: s.threadId }) });
    if (!r.ok) { if (!r.cancelled) window.alert('删除失败：' + r.error); return; }
    if (s.threadId) byThread.delete(s.threadId);
    D.sessions.splice(D.sessions.indexOf(s), 1);
    if (provider) window.__providerDirect.forget?.(s);
    if (state.active === s.id) {
      const next = D.sessions.find((x) => x.live && x.project === s.project && !x.agentThread) || D.sessions.find((x) => x.live && !x.agentThread)
        || (D.sessions.unshift(newSession({ project: s.project, agent: agentOf(s) })), D.sessions[0]);
      A.openSession(next.id);
    } else A.renderAll();
    toast('已删除会话');
  }
  // 侧栏右键菜单
  const ctx = document.createElement('div'); ctx.className = 'ctx-menu'; ctx.hidden = true; document.body.appendChild(ctx);
  // Single chat rows of the two-level menu (lancer-shell.js) carry data-chat-menu.
  document.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('[data-chat-menu]'); const s = row && sess(row.dataset.id);
    if (!s || !s.live || s.agentThread) return;
    e.preventDefault();
    const provider = window.__providerDirect?.handles(s);
    ctx.innerHTML = (provider ? '' : s.surface === 'cli' ? '<button data-c="rename">重命名</button>' : '<button data-c="rename">重命名</button><button data-c="archive">归档</button>') +
      (s.threadId ? '<button data-c="copy">复制会话 ID</button>' : '') + '<button data-c="delete" class="danger">删除…</button>';
    ctx.style.left = e.clientX + 'px'; ctx.style.top = e.clientY + 'px'; ctx.hidden = false; ctx.dataset.id = s.id;
  });
  ctx.addEventListener('click', (e) => {
    const c = e.target.dataset.c; const s = sess(ctx.dataset.id); ctx.hidden = true; if (!s) return;
    if (c === 'rename') startRename(s); else if (c === 'archive') archiveSession(s);
    else if (c === 'delete') deleteSession(s).catch((error) => window.alert('删除失败：' + error.message));
    else if (c === 'copy') { navigator.clipboard.writeText(s.threadId); toast('已复制'); }
  });
  window.addEventListener('click', () => { ctx.hidden = true; });
  document.addEventListener('dblclick', (e) => { const row = e.target.closest('[data-chat-menu]'); const s = row && sess(row.dataset.id); if (s?.live) startRename(s); });

  /* ---------- 模型 / 推理强度 / 速度 ---------- */
  let models = [];
    const EFFORT_ZH = { minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: 'Ultra' };
  async function loadModels() {
    const all = []; let cursor;
    for (let i = 0; i < 10; i++) {
      const r = await cx.request('model/list', { limit: 100, cursor, includeHidden: false });
      if (!r.ok) break;
      all.push(...(r.result?.data || [])); cursor = r.result?.nextCursor; if (!cursor) break;
    }
    models = all.filter((m) => !m.hidden);
    const active = sess(state.active);
    const shown = isChat(active) || window.__providerDirect?.handles(active) ? models.length > 0 : renderModels();
    syncSession(active);
    return shown;
  }
  function renderModels() {
    if (!models.length) return false;
    const sel = $('#modelSelect'); const keep = store.get('model');
    delete sel.dataset.chat;
    sel.dataset.live = '1';
    sel.innerHTML = models.map((m) => `<option value="${esc(m.model)}" title="${esc(m.description || '')}">${esc(m.displayName || m.model)}</option>`).join('');
    sel.value = models.some((m) => m.model === keep) ? keep : (models.find((m) => m.isDefault) || models[0]).model;
    sel.disabled = false;
    applyModelOptions();
    return true;
  }
  // 联网模式下不显示示例模型：拿到 Codex 的真实列表之前只显示占位
  function modelPlaceholder(text) {
    const sel = $('#modelSelect'); if (sel.dataset.live) return;
    sel.innerHTML = `<option value="">${esc(text)}</option>`; sel.disabled = true; sel.title = '模型列表来自 VPS 上的 Codex';
  }
  modelPlaceholder('正在获取模型…');

  // 单聊模型：Claude/Grok/Antigravity 的候选来自 VPS2 的 adapters.<provider>.models，每个会话各自记住选择。
  const chatProfiles = new Map();      // projectId -> routes.modelProfiles
  const chatProfileLoads = new Map();  // projectId -> Promise
  function loadChatProfiles(s) {
    const project = s?.project;
    const control = window.desk.orchestrator?.control;
    if (!project || !control || chatProfiles.has(project) || chatProfileLoads.has(project)) return;
    const loading = control({ projectId: project, operation: 'routes' }).then((r) => {
      if (r?.ok) chatProfiles.set(project, r.value?.modelProfiles || {});
    }).catch(() => {}).finally(() => {
      chatProfileLoads.delete(project);
      const active = sess(state.active);
      if (chatProfiles.has(project) && isChat(active) && active.project === project) syncSession(active);
    });
    chatProfileLoads.set(project, loading);
  }
  const agyProfiles = new WeakMap();
  const agyReads = new WeakMap();
  function profileFor(s) {
    return agentOf(s) === 'antigravity' ? agyProfiles.get(s) : chatProfiles.get(s?.project)?.[agentOf(s)];
  }
  function readAntigravityModels(s) {
    if (agyReads.has(s)) return agyReads.get(s);
    const request = chatApi.request('antigravity', 'model/list', s.threadId ? { threadId: s.threadId } : {}).then(reply => {
      const data = reply?.result?.data;
      if (!reply?.ok || !Array.isArray(data) || !data.length)
        throw Error('读取 Antigravity 单聊模型失败：' + (reply?.error || '单聊服务未返回目录，请重新连接或更新 VPS 单聊服务。'));
      const profile = { defaultModel: reply.result.defaultModel,
        models: Object.fromEntries(data.map(entry => [entry.id, { label: entry.label || entry.id }])) };
      agyProfiles.set(s, profile);
      if (state.active === s.id && !state.group) syncSession(s);
      return profile;
    }).finally(() => agyReads.delete(s));
    agyReads.set(s, request);
    return request;
  }
  // 输入框里的「刷新模型」：丢掉本机缓存，重新向 VPS 读取当前会话的模型列表（Codex / Claude / Grok / Antigravity）。
  let refreshingModels = false;
  async function refreshModels() {
    const button = $('#modelRefresh');
    const s = sess(state.active);
    if (refreshingModels || !s || window.__providerDirect?.handles(s)) return;
    refreshingModels = true;
    button?.classList.add('busy');
    if (button) button.disabled = true;
    try {
      const agent = agentOf(s);
      let count = 0;
      if (!isChat(s)) {
        if (!(await ensureReady(s))) throw Error('Codex 未连接');
        delete $('#modelSelect').dataset.live;
        if (!(await loadModels())) throw Error('Codex 没有返回模型');
        count = models.length;
      } else if (agent === 'antigravity') {
        if (!(await ensureReady(s))) throw Error('Antigravity 单聊未连接');
        agyProfiles.delete(s);
        const profile = await readAntigravityModels(s);
        count = Object.keys(profile.models || {}).length;
      } else {
        chatProfiles.delete(s.project);
        loadChatProfiles(s);
        await chatProfileLoads.get(s.project);
        if (!chatProfiles.has(s.project)) throw Error('读取模型失败，请检查主控线路');
        count = Object.keys(chatProfiles.get(s.project)?.[agent]?.models || {}).length;
      }
      if (state.active === s.id) syncSession(s);
      toast(`已刷新：${agentName(agent)} 可用 ${count} 个模型`);
    } catch (error) {
      toast('刷新模型失败：' + (error?.message || error));
    } finally {
      refreshingModels = false;
      button?.classList.remove('busy');
      if (button) button.disabled = false;
    }
  }
  $('#modelRefresh')?.addEventListener('click', refreshModels);

  function chatProfileModel(s) {
    const profile = profileFor(s);
    return profile?.models?.[s?.model] || {};
  }
  function applyChatEfforts(s) {
    const ef = $('#effortSelect');
    const model = chatProfileModel(s);
    const list = Array.isArray(model.efforts) ? model.efforts : [];
    const signature = [s.id, s.model, ...list].join('|');
    if (ef.dataset.chatSig !== signature) {
      ef.dataset.chatSig = signature;
      ef.innerHTML = list.map((effort) =>
        `<option value="${esc(effort)}">推理：${esc(EFFORT_ZH[effort] || effort)}</option>`).join('');
    }
    if (chatProfiles.has(s.project) && !list.includes(s.effort)) s.effort = list.includes(model.defaultEffort) ? model.defaultEffort : list[0];
    ef.value = s.effort || '';
    $('#effortWrap').hidden = !list.length;
  }
  function applyChatModels(s) {
    const sel = $('#modelSelect');
    const agent = agentOf(s);
    const profile = profileFor(s);
    const options = Object.entries(profile?.models || {});
    const signature = [s.project, agent, ...options.map(([id, p]) => `${id}:${p?.label || ''}`)].join('|');
    if (sel.dataset.live || sel.dataset.chatSig !== signature) {
      delete sel.dataset.live;
      sel.dataset.chatSig = signature;
      sel.innerHTML = '<option value="">默认模型（CLI）</option>' + options.map(([id, p]) =>
        `<option value="${esc(id)}" title="${esc(p?.strengths || '')}">${esc(p?.label || id)}</option>`).join('');
      sel.disabled = !options.length;
    }
    // 新会话没有选择时用配置里的 defaultModel，其次第一个模型；这样具体版本和推理强度一进来就可见。
    if (profile && !options.some(([id]) => id === s.model)) {
      s.model = options.some(([id]) => id === profile?.defaultModel) ? profile.defaultModel : options[0]?.[0];
    }
    sel.value = s.model || '';
    const chosen = options.find(([id]) => id === s.model)?.[1];
    sel.title = options.length
      ? ([s.model, chosen?.strengths].filter(Boolean).join(' · ') || '选择该单聊使用的模型')
      : `${agentName(agent)} 使用默认模型`;
    applyChatEfforts(s);
  }

  // 单聊（Claude/Grok/Antigravity）只保留通用输入；Codex 专有的模型、技能、附件和用量提示按会话切换
  let composerSession = '';
  function syncSession(s) {
    // 远程的任务式单聊（provider 字段）由 provider-direct.js 自己渲染，不要套用 Codex 单聊的控件状态。
    if (window.__providerDirect?.handles(s)) return;
    const agent = agentOf(s);
    const chat = isChat(s);
    const ta = $('#input');
    ta.placeholder = chat ? `向 ${agentName(agent)} 描述任务…` : '向 Codex 描述任务…';
    ta.title = chat ? '@ 引用本机文件 · Enter 发送 · Shift+Enter 换行' : '/ 命令 · $ 技能 · @ 文件';
    const modeSel = $('#modeSelect');
    if (s && modeSel) {
      // A conversation without its own choice starts in the last writable mode (never in 只读规划; first use 自动编辑).
      const Access = window.AgentDeskAccess;
      const mode = Access.coerce(s.mode || Access.newSessionMode(store, { native: !!s.native }), !!s.native,
        { locked: !!s.fullAccessLocked, store });
      if (s.live && s.mode !== mode) s.mode = mode;
      A.syncModeControls(s, mode);
    }
    renderConn();
    const sel = $('#modelSelect');
    if (chat) {
      sel.dataset.chat = '1'; delete sel.dataset.live;
      loadChatProfiles(s);
      applyChatModels(s);
    } else if (sel.dataset.chat) {
      delete sel.dataset.chat; delete sel.dataset.chatSig;
      if (!renderModels()) { modelPlaceholder('正在获取模型…'); $('#effortWrap').hidden = true; }
    }
    if (!chat) delete $('#effortSelect').dataset.chatSig;
    const key = (s?.id || '') + '|' + agent + '|' + chat;
    if (key === composerSession) return;
    composerSession = key;
    $('#attachBtn').hidden = false;
    renderAtt();
    $('#ctxHint').hidden = chat;
    $('#sbTokens').hidden = chat;
    const usageEl = $('#sbUsage'); if (usageEl) usageEl.hidden = chat;
    if (chat) {
      $('#tierWrap').hidden = true;

    } else {
      $('#ctxHint').hidden = false;
    }
  }
  function applyModelOptions() {
    const m = models.find((x) => x.model === $('#modelSelect').value); if (!m) return;
    $('#modelSelect').title = m.description || '';
    const ef = $('#effortSelect'); const list = m.supportedReasoningEfforts || [];
    const keepE = store.get('effort');
    ef.innerHTML = list.map((e) => `<option value="${e.reasoningEffort}" title="${esc(e.description || '')}">推理：${EFFORT_ZH[e.reasoningEffort] || e.reasoningEffort}</option>`).join('');
    ef.value = list.some((e) => e.reasoningEffort === keepE) ? keepE : (m.defaultReasoningEffort || list[0]?.reasoningEffort);
    $('#effortWrap').hidden = !list.length;
    const tiers = m.serviceTiers || []; const ts = $('#tierSelect');
    ts.innerHTML = '<option value="">标准速度</option>' + tiers.map((t) => `<option value="${esc(t.id)}" title="${esc(t.description || '')}">${esc(t.name)}</option>`).join('');
    const keepT = store.get('tier', ''); ts.value = tiers.some((t) => t.id === keepT) ? keepT : '';
    $('#tierWrap').hidden = !tiers.length;
  }
  $('#modelSelect').addEventListener('change', () => {
    const s = sess(state.active);
    if (s && isChat(s)) {
      s.model = $('#modelSelect').value || undefined;
      $('#modelSelect').title = $('#modelSelect').selectedOptions[0]?.title || '选择该单聊使用的模型';
      applyChatEfforts(s);
      return;
    }
    if ($('#modelSelect').dataset.live) { store.set('model', $('#modelSelect').value); applyModelOptions(); }
  });
  $('#effortSelect').addEventListener('change', (e) => {
    const s = sess(state.active);
    if (s && isChat(s)) { s.effort = e.target.value || undefined; return; }
    store.set('effort', e.target.value);
  });
  $('#tierSelect').addEventListener('change', (e) => store.set('tier', e.target.value));

  /* ---------- 用量 / 上下文 ---------- */
  function usageText(u) {
    const snap = u.rateLimits || u;
    const fmt = (w) => w ? `${w.windowDurationMins >= 10000 ? '本周' : w.windowDurationMins ? Math.round(w.windowDurationMins / 60) + ' 小时' : ''} ${w.usedPercent}%` : '';
    return [fmt(snap.primary), fmt(snap.secondary)].filter(Boolean).join(' · ') || '—';
  }
  function renderUsage() {
    let el = $('#sbUsage');
    if (!el) { el = document.createElement('button'); el.type = 'button'; el.className = 'sb-item clickable'; el.id = 'sbUsage'; $('#sbTokens').before(el); }
    if (usageOffline) {
      el.textContent = '用量 离线';
      el.title = '与 VPS 上的 Codex 的连接已断开，读不到实时额度；重新连接后自动更新\n点击查看所有成员的额度与分工';
      return;
    }
    if (!usage) { el.textContent = ''; return; }
    const snap = usage.rateLimits || usage;
    el.textContent = '用量 ' + usageText(usage);
    const reset = (w) => w?.resetsAt ? new Date((w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt)).toLocaleString() : '';
    el.title = `Codex 账户用量（ChatGPT 套餐）\n短周期重置：${reset(snap.primary)}\n长周期重置：${reset(snap.secondary)}\n点击查看所有成员的额度与分工`;
  }
  function renderTokens(s) {
    const t = s.tokens; if (!t) return;
    const tot = t.total?.totalTokens; if (tot != null) $('#sbTokens').textContent = (tot / 1000).toFixed(1) + 'k tokens';
    const win = t.modelContextWindow; const last = t.last?.totalTokens;
    if (win && last != null) $('#ctxHint').textContent = `上下文 ${Math.min(100, Math.round(last / win * 100))}%`;
  }

  /* ---------- 技能 ---------- */
  let skillsAt = 0;
  async function loadSkills(force) {
    skillsAt = Date.now();
    const projectId = cfg.projectId;
    const r = await cx.request('skills/list', { projectId, forceReload: !!force });
    if (projectId !== cfg.projectId) return;
    if (r.ok) skills.cloud = (r.result.data || []).flatMap((e) => e.skills || []).filter((k) => k.enabled !== false)
      .map((k) => ({ name: k.name, description: k.interface?.shortDescription || k.shortDescription || k.description || '', path: k.path, scope: k.scope, display: k.interface?.displayName }));
    skills.local = await skApi.local();
  }

  /* ---------- 输入框菜单：/ 命令、$ 技能、@ 文件 ---------- */
  const ta = $('#input');
  const menu = document.createElement('div'); menu.className = 'cmd-menu'; menu.hidden = true;
  $('.composer-box').appendChild(menu);
  let menuItems = []; let menuSel = 0; let menuTok = null;

  function tokenAtCaret() {
    const pos = ta.selectionStart; const before = ta.value.slice(0, pos);
    const m = /(^|\s)([\/$@])([^\s]*)$/.exec(before);
    if (!m) return null;
    const start = pos - m[3].length - 1;
    if (m[2] === '/' && start !== 0) return null;
    return { kind: m[2], q: m[3].toLowerCase(), start, end: pos };
  }
  function skillRows(q) {
    const match = (k) => !q || k.name.toLowerCase().includes(q) || (k.description || '').toLowerCase().includes(q) || (k.display || '').toLowerCase().includes(q);
    const local = skills.local.filter(match).map((k) => ({ type: 'skill', label: '$' + k.name, desc: k.description, badge: '本地', group: '本地技能（用到时上传到 VPS）', value: '$' + k.name + ' ' }));
    const sys = skills.cloud.filter((k) => k.scope === 'system' && match(k)).map((k) => ({ type: 'skill', label: '$' + k.name, desc: k.description, badge: '内置', group: '云端 · Codex 内置', value: '$' + k.name + ' ' }));
    const other = skills.cloud.filter((k) => k.scope !== 'system' && match(k)).map((k) => ({ type: 'skill', label: '$' + k.name, desc: k.description, badge: k.scope === 'repo' ? '项目' : '云端',
      group: '云端 · ' + (k.name.includes(':') ? k.name.split(':')[0] : '用户技能'), value: '$' + k.name + ' ' }));
    return [...local, ...sys, ...other];
  }
  function buildMenu(tok) {
    const s = sess(state.active);
    const chat = isChat(s);
    if (tok.kind === '/') {
      const cmds = COMMANDS.filter((c) => c.cmd.slice(1).startsWith(tok.q) && (!chat || !c.codexOnly))
        .map((c) => ({ type: 'cmd', label: c.cmd, desc: c.desc, group: '命令', value: c.cmd }));
      return (chat ? cmds : [...cmds, ...skillRows(tok.q)]).slice(0, 400);
    }
    if (tok.kind === '$') return chat ? [] : skillRows(tok.q).slice(0, 400);
    const root = rootOf(s);
    const files = W.tree.filter((n) => !n.dir && (!tok.q || n.path.toLowerCase().includes(tok.q))).slice(0, 60)
      .map((n) => ({ type: 'file', label: n.path, desc: '', group: W.access?.ok ? `工作区（${root}）` : '没有读取权限', value: pathFor(s, n.path) + ' ' }));
    return files;
  }
  function openMenu() {
    const tok = tokenAtCaret();
    if (!tok) return closeMenu();
    const s = sess(state.active);
    const chat = isChat(s);
    // 插件技能可能在连接后才陆续就绪：没拿到插件技能时，打开菜单顺手重新拉取（最多 30 秒一次）
    if (!chat && tok.kind !== '@' && ready && Date.now() - skillsAt > 4000 &&!skills.cloud.some((k) => k.scope !== 'system')) {
      loadSkills().then(() => { if (!menu.hidden) openMenu(); });
    }
    menuTok = tok; menuItems = buildMenu(tok); menuSel = 0;
    if (!menuItems.length) {
      const empty = tok.kind === '$' && chat ? `${agentName(agentOf(s))} 单聊不支持技能`
        : tok.kind === '@' ? (W.access?.ok ? '没有匹配的文件' : '没有读取工作区的权限')
        : chat ? '没有匹配的命令' : ready || skills.cloud.length ? '没有匹配项' : 'Codex 连接后会列出云端技能';
      menu.innerHTML = `<div class="cm-empty">${empty}</div>`;
      menu.hidden = false; return;
    }
    renderMenu(); menu.hidden = false;
  }
  function renderMenu() {
    let g = null; let html = '';
    menuItems.forEach((it, i) => {
      if (it.group !== g) { g = it.group; html += `<div class="cm-group">${esc(g)}</div>`; }
      html += `<div class="cm-row ${i === menuSel ? 'sel' : ''}" data-i="${i}"><span class="cm-label mono">${esc(it.label)}</span>${it.badge ? `<span class="cm-badge">${esc(it.badge)}</span>` : ''}<span class="cm-desc">${esc(it.desc || '')}</span></div>`;
    });
    menu.innerHTML = html;
    menu.querySelector('.cm-row.sel')?.scrollIntoView({ block: 'nearest' });
  }
  function closeMenu() { menu.hidden = true; menuTok = null; }
  function pick(i) {
    const it = menuItems[i]; if (!it || !menuTok) return;
    const v = ta.value;
    if (it.type === 'cmd') {
      ta.value = it.value; closeMenu();
      if (runCommand(it.value)) return;
      ta.focus(); return;
    }
    ta.value = v.slice(0, menuTok.start) + it.value + v.slice(menuTok.end);
    const pos = menuTok.start + it.value.length;
    ta.setSelectionRange(pos, pos); closeMenu(); A.autosize(); ta.focus();
  }
  ta.addEventListener('input', () => { if (sess(state.active)?.live) openMenu(); });
  ta.addEventListener('click', () => { if (sess(state.active)?.live) openMenu(); });
  ta.addEventListener('blur', () => setTimeout(closeMenu, 150));
  menu.addEventListener('mousedown', (e) => { const r = e.target.closest('.cm-row'); if (r) { e.preventDefault(); pick(+r.dataset.i); } });
  $('.composer-box').addEventListener('keydown', (e) => {               // 捕获阶段：先于“回车发送”
    if (menu.hidden && e.key === 'Escape') { const s = sess(state.active); if (s?.live && s.busy) { interrupt(s); e.preventDefault(); } return; }
    if (menu.hidden || !menuItems.length) { if (!menu.hidden && e.key === 'Escape') { closeMenu(); e.preventDefault(); } return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { menuSel = (menuSel + (e.key === 'ArrowDown' ? 1 : -1) + menuItems.length) % menuItems.length; renderMenu(); }
    else if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing) || e.key === 'Tab') pick(menuSel);
    else if (e.key === 'Escape') closeMenu();
    else return;
    e.preventDefault(); e.stopImmediatePropagation();
  }, true);

  // 输入时：休眠中则提前唤醒，并刷新空闲计时
  let lastTouch = 0;
  ta.addEventListener('input', () => {
    const s = sess(state.active);
    if (!s?.live) return;
    const agent = agentOf(s);
    if (agent !== 'codex') {
      if (chatStatus[agent]?.state === 'sleeping') chatApi.wake(agent);
      return;
    }
    if (conn.codex === 'sleeping') rm.wake();
    else if (Date.now() - lastTouch > 30000) { lastTouch = Date.now(); rm.touch(); }
  });

  /* ---------- 附件 ---------- */
  // Codex uploads in progress (main reports them per batch), shown on the session that started them.
  const codexUploads = new Map();
  let uploadSession = null;
  const uploadsFor = (s) => s && uploadSession === s.id ? [...codexUploads.values()] : [];
  fileApi?.onUploadProgress?.((event) => {
    if (!event?.batch) return;
    if (event.done) codexUploads.delete(event.batch);
    else {
      if (!codexUploads.size) uploadSession = state.active;
      codexUploads.set(event.batch, event);
    }
    if (!codexUploads.size) uploadSession = null;
    if (!state.group) renderAtt();
    renderUploadPanel();
  });
  // Every upload in progress, wherever it started (a single chat, a single chat inside a group, a Codex chat), also
  // shows in one floating panel on the top layer: inside the open modal dialog if there is one (the same rule as the
  // toast), otherwise over the page, so it is never hidden behind a dialog, the group view or another chat.
  const chatUploads = new Map();
  let uploadPanel = null;
  function renderUploadPanel() {
    const rows = [
      ...[...chatUploads.values()].map((up) => ({ name: up.name, pct: Math.round((up.progress || 0) * 100), text: `${Math.round((up.progress || 0) * 100)}%` })),
      ...[...codexUploads.values()].map((up) => ({ name: up.name, pct: Math.round((up.index + 1) / up.count * 100), busy: true,
        text: up.count > 1 ? `${up.index + 1}/${up.count}` : '上传中' })),
    ];
    if (!rows.length) { uploadPanel?.remove(); uploadPanel = null; return; }
    if (!uploadPanel) {
      uploadPanel = document.createElement('div');
      uploadPanel.className = 'upload-panel';
      uploadPanel.setAttribute('role', 'status');
      uploadPanel.setAttribute('aria-live', 'polite');
    }
    const modal = [...document.querySelectorAll('dialog[open]')].filter((d) => d.matches(':modal')).at(-1);
    const host = modal || document.body;
    if (uploadPanel.parentElement !== host) host.append(uploadPanel);
    uploadPanel.innerHTML = `<div class="upload-panel-title">正在上传 ${rows.length} 个附件</div>` + rows.map((row) =>
      `<div class="upload-row"><span class="upload-name" title="${esc(row.name)}">${esc(row.name)}</span><span class="upload-pct">${esc(row.text)}</span>
        <span class="upload-track${row.busy ? ' busy' : ''}"><span style="width:${Math.max(2, Math.min(100, row.pct))}%"></span></span></div>`).join('');
  }
  // A dialog opening or closing moves the panel to the new top layer.
  new MutationObserver(() => { if (uploadPanel) renderUploadPanel(); })
    .observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
  function renderAtt() {
    const s = sess(state.active);
    if (window.__providerDirect?.handles(s)) { window.__providerDirect.render(s); return; }
    if (isChat(s)) {
      // D9: success is shown only after the server's receipt; before that the pill says where the file is.
      const label = (file) => file.upload?.state === 'received' ? '✓ 已上传（服务器已校验）'
        : file.upload?.state === 'uploading' ? `上传中 ${Math.round((file.upload.progress || 0) * 100)}%`
          : file.upload?.state === 'failed' ? '上传失败，发送时会重试' : '仅在本机，未上传';
      // While uploading, the pill fills from left to right with the bytes the server has taken.
      const bar = (file) => file.upload?.state === 'uploading'
        ? ` uploading" style="--upload:${Math.max(2, Math.min(100, Math.round((file.upload.progress || 0) * 100)))}%` : '';
      $('#attachList').innerHTML = (s.chatAttachments || []).map(file =>
        `<button type="button" class="attach-pill${file.upload?.state === 'received' ? ' ok' : file.upload?.state === 'failed' ? ' failed' : ''}${bar(file)}" data-live-chat-attachment="${esc(file.id)}" title="${esc(label(file))}；点击移除">${esc(file.name)} · ${esc(label(file))} ×</button>`).join('');
      return;
    }
    // Codex: a file goes up in one request, so the pill shows which file of how many, with a moving bar.
    const sending = uploadsFor(s).map((up) => `<span class="attach-pill uploading busy" style="--upload:${Math.round((up.index + 1) / up.count * 100)}%" title="正在上传到 VPS">${esc(up.name)} · 上传中${up.count > 1 ? ` ${up.index + 1}/${up.count}` : ''}…</span>`).join('');
    $('#attachList').innerHTML = (s?.codexAttachments || []).map((a, i) => `<span class="attach-pill" data-li="${i}" title="${esc(a.path)}（点击移除）">${a.image ? '🖼 ' : ''}${esc(a.name)} ×</span>`).join('') + sending;
  }
  $('#attachList').addEventListener('click', (e) => {
    const id = e.target.closest('[data-live-chat-attachment]')?.dataset.liveChatAttachment;
    if (id) {
      const s = sess(state.active);
      if (!isChat(s) || s.busy) return;
      s.chatAttachments = (s.chatAttachments || []).filter(file => file.id !== id);
      fileApi.forgetChat(id);
      renderAtt();
      return;
    }
    const p = e.target.closest('[data-li]'); if (!p) return;
    e.stopImmediatePropagation(); sess(state.active)?.codexAttachments?.splice(+p.dataset.li, 1); renderAtt();
  }, true);
  // Claude / Grok / Antigravity chats: any file type, up to MAX_ATTACH per message; a folder arrives as one .zip.
  const MAX_ATTACH = 10;
  // Direct chat v2 (D9): attachments go to the server as soon as they are chosen, when the conversation exists.
  // Returns whether the server takes uploads now (direct chat v2, with receipts) or only with the message (v1).
  async function uploadNow(s, files) {
    if (!files.length || !s.threadId || !fileApi.uploadChat) return false;
    const result = await fileApi.uploadChat(agentOf(s), s.threadId, files.map((file) => file.id)).catch(() => null);
    return result?.ok === true && result.v2 === true;
  }
  const notice = window.AgentDeskAttachNotice;
  window.desk?.chat?.onAttachment?.((event) => {
    for (const s of D.sessions || []) {
      const file = (s.chatAttachments || []).find((item) => item.id === event.id);
      if (!file) continue;
      const before = file.upload?.state;
      file.upload = { state: event.state, progress: event.progress, receivedAt: event.receivedAt, error: event.error };
      if (event.state === 'uploading') chatUploads.set(event.id, { name: file.name, progress: event.progress });
      else chatUploads.delete(event.id);
      renderUploadPanel();
      if (state.active === s.id && !state.group) renderAtt();
      // The success the server confirmed, once per file.
      if (event.state === 'received' && before !== 'received' && notice) toast(notice.received(file.name));
    }
  });
  function addChatFiles(s, { files = [], errors = [] }) {
    const current = s.chatAttachments || [];
    const accepted = files.slice(0, Math.max(0, MAX_ATTACH - current.length));
    s.chatAttachments = [...current, ...accepted];
    for (const file of files.slice(accepted.length)) fileApi.forgetChat(file.id);
    if (state.active === s.id && !state.group) renderAtt();
    const problem = errors.length || accepted.length < files.length ? errors.join('；') || `每条消息最多附加 ${MAX_ATTACH} 个文件。` : '';
    // Success is announced too (it used to be silent), saying where the files are now.
    uploadNow(s, accepted).then((uploading) => {
      const text = [problem, notice ? notice.added(accepted, uploading ? 'upload' : 'chat') : (accepted.length ? `已添加 ${accepted.length} 个附件` : '')].filter(Boolean).join('；');
      if (text) toast(text);
    });
  }
  const fileToBase64 = (f) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = () => rej(fr.error); fr.readAsDataURL(f); });
  const pastedName = (f) => f.name && f.name !== 'image.png' ? f.name
    : `粘贴${f.type.startsWith('image/') ? '图片' : '文件'}-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.${(f.type.split('/')[1] || 'bin').replace(/[^\w]/g, '').slice(0, 8) || 'bin'}`;
  async function attach(folders = false) {
    const s = sess(state.active);
    if (isChat(s)) {
      if (s.busy) return;
      addChatFiles(s, await fileApi.pickChat(s.project, folders));
      return;
    }
    if (!(await ensureReady(s))) return;
    const r = await fileApi.pick(folders, s.project);
    (s.codexAttachments ||= []).push(...(r.files || [])); renderAtt();
    if (!r.ok) toast('上传失败：' + (r.error === 'project_not_found' ? '这个项目还没在「工作区」里建好，请先添加或选择工作区' : r.error));
    else if (r.files.length) toast(`已上传 ${r.files.length} 个文件到 VPS`);
  }
  ta.addEventListener('paste', async (e) => {
    const session = sess(state.active);
    if (!session?.live) return;
    // Any pasted file (screenshots, copied documents…), not only images.
    const pasted = [...(e.clipboardData?.files || [])];
    if (!pasted.length) return;
    e.preventDefault();
    if (window.__providerDirect?.handles(session)) { window.__providerDirect.pasteFiles(session, pasted); return; }
    if (isChat(session)) {
      if (session.busy) return;
      for (const f of pasted) addChatFiles(session, await fileApi.pasteChat(session.project, pastedName(f), await fileToBase64(f)));
      return;
    }
    if (!(await ensureReady(session))) return;
    for (const f of pasted) {
      const r = await fileApi.uploadData(pastedName(f), await fileToBase64(f), session.project);
      if (r.ok) { (session.codexAttachments ||= []).push(r.file); renderAtt(); } else toast('上传失败：' + r.error);
    }
  });

  /* ---------- 拖放：资源管理器文件 → 附件；右侧文件树 → @ 引用 ---------- */
  const DRAG_TYPE = 'application/x-agentdesk-path';
  const center = document.querySelector('main.center');
  const overlay = document.createElement('div');
  overlay.className = 'drop-overlay'; overlay.hidden = true;
  center.appendChild(overlay);
  const dragKind = (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    return types.includes(DRAG_TYPE) ? 'tree' : types.includes('Files') ? 'files' : '';
  };
  // 不靠 dragenter/dragleave 计数（拖出窗口、按 Esc 取消、在窗口外松手时浏览器可能不发 leave，遮罩会卡住）；
  // 拖动期间 dragover 每几十毫秒触发一次，停了就收起遮罩
  let overlayKind = '', dragTimer = 0;
  const hideOverlay = () => { clearTimeout(dragTimer); overlayKind = ''; overlay.hidden = true; };
  // A native CLI chat takes drops itself (native-cli.js uploads them to VPS2 and types the paths).
  const cliOpen = () => !state.group && sess(state.active)?.surface === 'cli';
  // The drop zone: the classic centre, or the group/chat surface (lancer-shell.js #lancerShell, mounted on <body>
  // outside main.center while the classic workbench is hidden). 0.8.12: drops there were refused as "outside".
  const lancerZone = () => { const host = document.getElementById('lancerShell'); return host && !host.hidden && document.body.classList.contains('lancer-mode') ? host : null; };
  const inZone = (target) => center.contains(target) || Boolean(lancerZone()?.contains(target));
  const showOverlay = (k) => {
    clearTimeout(dragTimer); dragTimer = setTimeout(hideOverlay, 300);
    const zone = lancerZone() || center;
    if (overlay.parentElement !== zone) zone.appendChild(overlay);
    overlay.classList.toggle('in-lancer', zone !== center);
    if (cliOpen()) { hideOverlay(); return; }
    const session = sess(state.active);
    const groupOpen = !!state.group && k === 'files';
    const live = groupOpen || !!session?.live;
    const chat = false;   // every chat takes attachments now
    if (!overlay.hidden && overlayKind === k + live + groupOpen) return;
    overlayKind = k + live + groupOpen;
    overlay.innerHTML = `<div class="drop-card">${k === 'tree' ? svg('file') : '<svg viewBox="0 0 24 24"><path d="M20 11.5l-7.8 7.8a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8"/></svg>'}<div><b>${!live ? '示例会话不支持添加文件' : k === 'tree' ? '松开以引用这个路径' : chat ? '单聊不支持附件' : groupOpen ? '松开填入文件路径' : '松开以添加为附件'}</b><span>${!live ? '请切换到已连接工作区的会话' : k === 'tree' ? `插入到输入框，${agentName(agentOf(session))} 会通过本机文件工具访问` : groupOpen ? '松开把本机路径填进消息，组长直接读这台电脑上的文件；按住 Shift 松开改为上传附件' : isChat(session) || window.__providerDirect?.handles(session) ? '任意类型的文件或文件夹（文件夹打包成 .zip），每个 ≤25 MB，最多 10 个' : '测试目录内的文件直接引用路径；其他文件和文件夹上传到 VPS（每个 ≤25 MB）'}</span></div></div>`;
    overlay.classList.toggle('bad', !live || (chat && k === 'files'));
    overlay.hidden = false;
  };
  // 整个窗口都拦住默认行为，避免把文件当网页打开；只有在对话区上方才显示遮罩
  window.addEventListener('dragover', (e) => {
    const k = dragKind(e); if (!k) return;
    e.preventDefault();
    if (inZone(e.target)) { showOverlay(k); e.dataTransfer.dropEffect = state.group && k === 'files' ? 'copy' : sess(state.active)?.live ? (k === 'tree' ? 'link' : 'copy') : 'none'; }
    else { hideOverlay(); e.dataTransfer.dropEffect = 'none'; }
  });
  window.addEventListener('drop', (e) => { if (dragKind(e)) e.preventDefault(); hideOverlay(); });
  document.addEventListener('dragenter', (e) => { const k = dragKind(e); if (k && inZone(e.target)) { e.preventDefault(); showOverlay(k); } });
  // 任何普通鼠标/键盘/失焦事件都说明拖动已结束
  ['dragend', 'mousemove', 'mousedown', 'blur'].forEach((t) => window.addEventListener(t, () => { if (!overlay.hidden) hideOverlay(); }, true));
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !overlay.hidden) hideOverlay(); }, true);
  document.addEventListener('drop', async (e) => {
    const k = dragKind(e); if (!k || !inZone(e.target)) return;
    if (cliOpen()) { hideOverlay(); return; }
    e.preventDefault(); e.stopPropagation(); hideOverlay();
    if (state.group && k === 'files') {
      // 0.8.6: the lead reads anywhere on this computer, so a dropped file becomes its path in the message (nothing is
      // copied). Shift while dropping, or a file without a local path (e.g. from a web page), is attached as before.
      const files = [...e.dataTransfer.files];
      const paths = e.shiftKey ? [] : window.desk?.files?.pathsOf?.(files) || [];
      if (files.length && paths.length === files.length && paths.every(Boolean)) { window.__group?.insertPaths?.(paths); return; }
      window.__group?.addFiles?.(e.dataTransfer.files);
      return;
    }
    const session = sess(state.active);
    if (!session?.live) { toast('示例会话不支持添加文件'); return; }
    if (k === 'tree') { mention(e.dataTransfer.getData(DRAG_TYPE)); return; }
    if (window.__providerDirect?.handles(session)) { window.__providerDirect.dropFiles(session, e.dataTransfer.files); return; }
    if (isChat(session)) {
      if (session.busy) return;
      addChatFiles(session, await fileApi.dropChat(session.project, e.dataTransfer.files));
      return;
    }
    const list = [...e.dataTransfer.files];
    if (!list.length) return;
    await addDropped(list, session);
  }, true);
  async function addDropped(list, session) {
    if (!(await ensureReady(session))) return;
    toast(`正在处理 ${list.length} 个文件…`);
    applyDropResult(await fileApi.drop(list, session.project), session);
  }
  function applyDropResult(r, session = sess(state.active)) {
    if (!session) return;
    for (const p of r.mentions || []) {
      if (session.id === state.active) mention(p);
      else session.draft = ((session.draft || '') + ' ' + pathFor(session, p)).trimStart() + ' ';
    }
    if (r.files?.length) { (session.codexAttachments ||= []).push(...r.files); renderAtt(); }
    const parts = [];
    if (r.files?.length) parts.push(`已上传 ${r.files.length} 个附件到 VPS`);
    if (r.mentions?.length) parts.push(`已引用 ${r.mentions.length} 个测试目录内的路径`);
    if (r.errors?.length) parts.push(r.errors.join('；'));
    toast(parts.join('，') || '没有可添加的文件');
    if (!state.group && session.id === state.active) ta.focus();
  }
  // 右侧文件树的节点可以拖到对话区
  $('#panelBody').addEventListener('dragstart', (e) => {
    const n = e.target.closest?.('.node[data-path]'); if (!n || !sess(state.active)?.live) return;
    e.dataTransfer.setData(DRAG_TYPE, n.dataset.path);
    e.dataTransfer.setData('text/plain', pathFor(sess(state.active), n.dataset.path));
    e.dataTransfer.effectAllowed = 'copyLink';
  });

  /* ---------- 右侧面板：改动 / 终端 / 文件 ---------- */
  function diffTable(text) {
    let o = 0, n = 0; const rows = [];
    for (const l of String(text).split('\n')) {
      if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|\\ No newline)/.test(l)) continue;
      if (l.startsWith('@@')) { const m = /-(\d+)(?:,\d+)? \+(\d+)/.exec(l); if (m) { o = +m[1] - 1; n = +m[2] - 1; } rows.push(`<tr class="hunk"><td colspan="4">${esc(l)}</td></tr>`); continue; }
      if (l.startsWith('+')) { n++; rows.push(`<tr class="add"><td class="ln"></td><td class="ln">${n}</td><td class="sign">+</td><td>${esc(l.slice(1))}</td></tr>`); }
      else if (l.startsWith('-')) { o++; rows.push(`<tr class="del"><td class="ln">${o}</td><td class="ln"></td><td class="sign">−</td><td>${esc(l.slice(1))}</td></tr>`); }
      else if (l.startsWith(' ')) { o++; n++; rows.push(`<tr class="ctx"><td class="ln">${o}</td><td class="ln">${n}</td><td class="sign"> </td><td>${esc(l.slice(1))}</td></tr>`); }
    }
    return rows.length ? `<table>${rows.join('')}</table>` : '<div class="empty-note">（没有可显示的文本差异）</div>';
  }
  const STATUS = (f) => f.untracked ? ['U', '新文件'] : (f.index === 'D' || f.work === 'D') ? ['D', '已删除'] : (f.index === 'A') ? ['A', '新增'] : (f.index === 'R') ? ['R', '重命名'] : ['M', '已修改'];
  // The folder itself is missing, which is not a permission problem: offer to pick another one instead of icacls.
  function missingFolder(error) { return /ENOENT|no such file or directory|找不到|不存在/i.test(String(error || '')); }
  function noAccessHtml() {
    const project = A.proj(sess(state.active)?.project);
    if (localRoot && missingFolder(W.access?.error)) {
      return `<div class="empty-note">本机文件夹不存在：<code>${esc(localRoot)}</code><br>可能被移动、改名或删除了。把它恢复后会自动读取，或者给这个项目换一个文件夹。<br>
        ${project?.id && window.AgentDeskProjects?.relink ? `<button type="button" class="btn" data-relink-project="${esc(project.id)}">重新选择文件夹</button>` : ''}</div>`;
    }
    if (!localRoot || isMac) return `<div class="empty-note">${esc(W.access?.error || '没有可用的本机工作区。')}</div>`;
    return `<div class="empty-note">AgentDesk 还不能读取 <code>${esc(localRoot)}</code>（${esc(W.access?.error || '')}）。<br>
      需要给当前账户加只读权限：在管理员 PowerShell 运行<br><code>icacls "${esc(localRoot)}" /grant "${esc('${env:USERNAME}')}:(OI)(CI)RX"</code></div>`;
  }
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-relink-project]');
    if (!button) return;
    button.disabled = true;
    window.AgentDeskProjects.relink(button.dataset.relinkProject).finally(() => { button.disabled = false; });
  });
  function renderChanges(body) {
    const s = sess(state.active);
    if (!W.access) { body.innerHTML = '<div class="empty-note">正在读取工作区…</div>'; return; }
    if (!W.access.ok) { body.innerHTML = noAccessHtml(); return; }
    const c = W.changes;
    if (!c) { body.innerHTML = '<div class="empty-note">正在读取改动…</div>'; return; }
    if (!c.repo) { body.innerHTML = `<div class="empty-note">${esc(localRoot)} 可在「文件」中查看。Git 改动面板适用于仓库根目录。</div>`; return; }
    const tot = c.files.reduce((a, f) => [a[0] + f.add, a[1] + f.del], [0, 0]);
    let html = `<div class="chg-head"><span class="chg-branch">${svg('term')}${esc(c.branch || '')}</span><span>${c.files.length} 个文件</span>
      <span class="a">+${tot[0]}</span><span class="d">−${tot[1]}</span><span class="grow"></span><button class="icon-btn" data-ch="refresh" title="刷新">↻</button></div>`;
    if (!c.files.length) html += `<div class="inspector-empty"><div>${svg('file')}</div><strong>工作区没有未提交的改动</strong><span>修改文件后，可以在这里查看差异。</span></div>`;
    for (const f of c.files) {
      const [code, label] = STATUS(f); const open = W.open.has(f.path);
      html += `<div class="chg-file ${open ? 'open' : ''}" data-path="${esc(f.path)}">
        <div class="chg-row">${svg('chev').replace('<svg', '<svg class="chev"')}<span class="st st-${code}" title="${label}">${code}</span>
          <span class="path" title="${esc(winPath(f.path))}">${esc(f.path)}</span>
          <span class="stat">${f.binary ? '二进制' : `<span class="a">+${f.add}</span><span class="d">−${f.del}</span>`}</span>
          <span class="chg-act"><button data-ch="mention" title="在输入框引用这个文件">@</button><button data-ch="revert" title="让 Codex 撤销这个文件的改动">撤销…</button></span></div>
        ${open ? `<div class="chg-diff">${W.diffCache.has(f.path) ? diffTable(W.diffCache.get(f.path)) : '<div class="empty-note">载入中…</div>'}</div>` : ''}</div>`;
    }
    if (s?.diffs?.length) html += `<div class="chg-sub">VPS 工作区（本轮）</div><div class="chg-diff">${diffTable(s.diffs[0])}</div>`;
    body.innerHTML = `<div class="changes">${html}</div>`;
    for (const p of W.open) if (!W.diffCache.has(p) && c.files.some((f) => f.path === p)) loadDiff(p);
  }
  async function loadDiff(p) {
    const revision = workspaceRevision;
    W.diffCache.set(p, ''); const r = await wsApi.diff(p);
    if (revision !== workspaceRevision) return;
    W.diffCache.set(p, r.text || r.error || ''); if (state.panel === 'diff') A.renderPanel();
  }
  function renderTermPanel(body) {
    const s = sess(state.active);
    body.innerHTML = `<div class="term"><div class="term-out" id="termOut"></div><div class="term-in ro"><span>只读</span><input disabled placeholder="这里显示 Codex 在 VPS / Windows 上执行的命令和输出" /></div></div>`;
    const o = $('#termOut');
    const local = s.items.filter((item) => item.t === 'localCommand').flatMap(({ run }) => [
      ['p', '本机 · ' + run.cwd + ' $ ' + run.name + ' · ' + localCommandLabel(run)],
      ...localCommandOutput(run).split('\n').map((line) => ['', line]),
    ]);
    const lines = s.term.concat(local);
    o.innerHTML = (lines.length ? lines : [['', '本机和 VPS 命令的输出会显示在这里。']]).slice(-2000).map(([c, l]) => `<div class="${c}">${esc(l)}</div>`).join('');
    o.parentElement.parentElement.scrollTop = 1e9;
  }
  function renderFiles(body) {
    if (!W.access) { body.innerHTML = '<div class="empty-note">正在读取工作区…</div>'; return; }
    if (!W.access.ok) { body.innerHTML = noAccessHtml(); return; }
    const mods = new Map((W.changes?.files || []).map((f) => [f.path, STATUS(f)[0]]));
    const hidden = (n) => { const parts = n.path.split('/'); for (let i = 1; i < parts.length; i++) if (W.collapsedDirs.has(parts.slice(0, i).join('/'))) return true; return false; };
    const tree = W.tree.filter((n) => !hidden(n)).map((n) => {
      const m = mods.get(n.path);
      return `<div class="node ${n.path === W.sel ? 'sel' : ''} ${n.dir ? 'dir' : ''}" draggable="true" title="拖到对话区可引用路径" style="padding-left:${10 + n.depth * 14}px" data-path="${esc(n.path)}" data-dir="${n.dir ? 1 : ''}">
        ${n.dir ? svg(W.collapsedDirs.has(n.path) ? 'chev' : 'chevDown').replace('<svg', '<svg class="tw"') : '<span class="tw"></span>'}${svg(n.dir ? 'folder' : 'file')}<span>${esc(n.name)}</span>${m ? `<span class="mod ${m}">${m}</span>` : ''}</div>`;
    }).join('');
    let pv = '<div class="empty-note">选择左侧文件查看内容</div>';
    if (W.sel && W.preview) {
      const r = W.preview;
      const content = r.error ? `<div class="empty-note">${esc(r.error)}</div>` : r.binary ? '<div class="empty-note">二进制文件，不显示内容</div>' : r.tooLarge ? `<div class="empty-note">文件较大（${(r.size / 1024).toFixed(0)} KB），不预览</div>`
        : `<pre class="mono">${String(r.text).split('\n').map((l) => `<span>${esc(l) || ' '}</span>`).join('')}</pre>`;
      pv = `<div class="preview-head mono"><span>${esc(W.sel)}</span><span class="grow"></span><button class="btn" data-fa="mention">@ 引用</button></div>${content}`;
    }
    body.innerHTML = `<div class="files"><div class="tree">${tree || '<div class="empty-note">目录是空的</div>'}${W.treeTruncated ? '<div class="empty-note">文件太多，只显示前 3000 个</div>' : ''}</div><div class="preview" id="preview">${pv}</div></div>`;
  }
  function renderPanel(panel, body) {
    if (!state.group) $('#diffBadge').textContent = W.changes?.files?.length || '';
    if (panel === 'diff') renderChanges(body);
    else if (panel === 'terminal') renderTermPanel(body);
    else renderFiles(body);
  }
  function mention(p) {
    const v = ta.value; const ins = pathFor(sess(state.active), p) + ' ';
    ta.value = v && !/\s$/.test(v) ? v + ' ' + ins : v + ins; A.autosize(); ta.focus();
  }
  $('#panelBody').addEventListener('click', async (e) => {
    const s = sess(state.active); if (!s?.live) return;
    const ch = e.target.closest('[data-ch]');
    if (ch) {
      e.stopImmediatePropagation();
      const f = ch.closest('.chg-file')?.dataset.path;
      if (ch.dataset.ch === 'refresh') { refreshChanges(true); toast('已刷新'); }
      else if (ch.dataset.ch === 'mention') mention(f);
      else if (ch.dataset.ch === 'revert') { ta.value = `请撤销 ${pathFor(s, f)} 的所有未提交改动（用 git restore / 删除新文件），完成后用 git status --short 确认。`; A.autosize(); ta.focus(); }
      return;
    }
    const row = e.target.closest('.chg-row');
    if (row) {
      e.stopImmediatePropagation();
      const p = row.parentElement.dataset.path;
      if (W.open.has(p)) W.open.delete(p); else { W.open.add(p); W.diffCache.delete(p); }
      A.renderPanel(); return;
    }
    if (e.target.closest('[data-fa="mention"]')) { e.stopImmediatePropagation(); mention(W.sel); return; }
    const nd = e.target.closest('.node');
    if (nd) {
      e.stopImmediatePropagation();
      const p = nd.dataset.path;
      if (nd.dataset.dir) { W.collapsedDirs.has(p) ? W.collapsedDirs.delete(p) : W.collapsedDirs.add(p); store.set('collapsedDirs', [...W.collapsedDirs]); A.renderPanel(); return; }
      W.sel = p; W.preview = { text: '载入中…' }; A.renderPanel();
      const revision = workspaceRevision;
      const preview = await wsApi.read(p);
      if (revision !== workspaceRevision || W.sel !== p) return;
      W.preview = preview; A.renderPanel();
    }
  }, true);

  // 工作区刷新（本地读取，不占 VPS）
  let chgTimer = null;
  function refreshChanges(now) {
    clearTimeout(chgTimer);
    chgTimer = setTimeout(async () => {
      if (!W.access?.ok) return;
      const revision = workspaceRevision;
      const [c, t] = await Promise.all([wsApi.changes(), wsApi.tree()]);
      if (revision !== workspaceRevision) return;
      W.changes = c; W.tree = t.items || []; W.treeTruncated = !!t.truncated;
      W.diffCache.clear();
      if (W.sel && state.panel === 'files' && W.tree.some((n) => n.path === W.sel)) {
        const selected = W.sel;
        const preview = await wsApi.read(selected);
        if (revision !== workspaceRevision) return;
        if (selected === W.sel) W.preview = preview;
      }
      if (state.group) {
        if (A.proj(state.group)?.live && state.panelOpen && state.panel === 'files') A.renderPanel();
        return;
      }
      if (sess(state.active)?.live && state.panelOpen) A.renderPanel();
      else if (sess(state.active)?.live) $('#diffBadge').textContent = c.files?.length || '';
    }, now ? 0 : 400);
  }

  /* ---------- 初始化 ---------- */
  function avatarState(s) {
    if (window.__providerDirect?.handles(s)) return window.__providerDirect.avatarState(s);
    if (!s.live) return null;
    if (s.status === 'waiting') return 'asking';
    if (s.busy) {
      const item = s.items.at(-1);
      if (item?.kind === '压缩上下文') return 'compacting';
      return item?.t === 'reason' || item?.t === 'thinking' ? 'thinking' : 'tool';
    }
    const agent = agentOf(s);
    if (agent !== 'codex') return chatStatus[agent]?.state === 'sleeping' ? 'asleep' : 'idle';
    if (conn.codex === 'sleeping') return 'asleep';
    const limits = usage?.rateLimits || usage;
    if ([limits?.primary, limits?.secondary].some((limit) => limit?.usedPercent >= 100)) return 'limited';
    return 'idle';
  }

  // A finished turn that changed files on this computer: show what changed and offer to undo it.
  window.desk?.checkpoints?.onReady((summary) => {
    const s = summary && byThread.get(summary.threadId);
    if (!s || s.items.some((x) => x.t === 'checkpoint' && x.turnId === summary.turnId)) return;
    s.items.push({ t: 'checkpoint', turnId: summary.turnId, files: summary.files, state: 'ready' });
    render();
  });
  document.addEventListener('click', async (e) => {
    const stop = e.target.closest?.('[data-cancel-local-command]');
    if (stop) {
      const s = sess(state.active);
      if (!s?.threadId) return;
      const run = await window.desk.localCommands.cancel(agentOf(s), s.threadId, stop.dataset.cancelLocalCommand);
      if (run) updateLocalCommand(s, run);
      else toast('找不到这次本机命令的运行记录');
      return;
    }
    const button = e.target.closest?.('[data-checkpoint-undo]');
    if (!button) return;
    const s = sess(state.active);
    const it = s?.items.find((x) => x.t === 'checkpoint' && x.turnId === button.dataset.checkpointUndo);
    if (!it || it.state !== 'ready') return;
    if (!window.confirm(`把本轮改动的 ${it.files.length} 个文件恢复到本轮开始前？\n本轮新建的文件会移到废纸篓；之后又被改过的文件会跳过，不会覆盖。`)) return;
    it.state = 'busy'; render();
    const r = await window.desk.checkpoints.undo(it.turnId);
    if (!r.ok) { it.state = 'ready'; render(); toast('撤销失败：' + r.error); return; }
    it.state = 'undone'; it.skipped = r.skipped.length; render();
    toast(r.skipped.length ? `已恢复 ${r.restored.length} 个，跳过 ${r.skipped.length} 个：${r.skipped.slice(0, 3).map((x) => x.path.split(/[\\/]/).pop() + '（' + x.reason + '）').join('、')}` : `已恢复 ${r.restored.length} 个文件`);
    refreshChanges();
  });

  window.__live = { md, send, resolve, answerQuestion, runHandover, modeToPolicy, itemHtml, renderPanel, attach, onOpen, newSession, applyDropResult, avatarState, usage: () => usageOffline ? null : usage, syncSession };
  async function workspaceChanged() {
    const revision = ++workspaceRevision;
    const [config, access] = await Promise.all([rm.config(), wsApi.access()]);
    if (revision !== workspaceRevision) return;
    if (cfg.projectId !== config.projectId || cfg.workspace !== config.workspace || localRoot !== (config.localWorkspace || '')) {
      cfg = config;
      localRoot = config.localWorkspace || '';
      Object.assign(W, { tree: [], changes: null, sel: null, preview: null, treeTruncated: false });
      W.open.clear();
      W.diffCache.clear();
      skills.cloud = [];
      renderAtt();
      if (ready) {
        loadSkills().catch(() => {});
        if (!loadedHistory.has(cfg.projectId)) loadHistory().then((ok) => { if (ok) loadedHistory.add(config.projectId); }).catch(() => {});
      }
    }
    W.access = access;
    if (access.ok) refreshChanges(true);
    else if (state.panelOpen) A.renderPanel();
  }
  rm.onStatus(renderConn);
  rm.status().then(renderConn);
  async function reconnectActive() {
    // A Windows-native chat runs on the PC itself: reconnecting resumes the thread and picks up a turn still running there.
    const session = sess(state.active);
    if (!state.group && session?.native && session.threadId) {
      const reply = await resumeThread(session, { excludeTurns: true });
      if (!reply.ok) { toast('恢复会话失败：' + reply.error); return; }
      session.subscribed = true; byThread.set(session.threadId, session);
      session.turnId = reply.result.activeTurnId || null;
      session.busy = !!session.turnId;
      session.status = session.busy ? 'running' : 'idle';
      if (session.busy) thinking(session, '正在继续原任务…');
      await restoreLocalCommands(session);
      A.renderAll();
      toast(session.busy ? '已接回正在运行的任务' : '已恢复原会话');
      return;
    }
    const agent = activeAgent();
    if (agent !== 'codex' && chatApi) {
      if (chatStatus[agent]?.state === 'sleeping') { chatApi.wake(agent); toast(`正在唤醒 ${agentName(agent)}…`); }
      else { chatApi.reconnect(agent); toast(`正在重新连接 ${agentName(agent)}…`); }
      return;
    }
    if (conn.codex === 'sleeping') { rm.wake(); toast('正在唤醒 Codex…'); } else { rm.reconnect(); toast('正在重新连接…'); }
  }
  $('#sbConn').addEventListener('click', reconnectActive);
  $('#sbReconnect').addEventListener('click', reconnectActive);
  const desktopButton = $('#sbDesktop');
  const displayDesktop = (enabled) => {
    desktopButton.textContent = enabled ? '本机桌面：开启' : '本机桌面：关闭';
    desktopButton.setAttribute('aria-pressed', String(enabled));
  };
  window.desk.desktop.enabled().then(displayDesktop);
  window.desk.desktop.onEnabled(displayDesktop);
  desktopButton.addEventListener('click', () => window.desk.desktop.toggle().then(displayDesktop));
  window.desk.localCommands?.onUpdate(({ agent, threadId, run }) => {
    const s = byThread.get(threadId);
    if (s && agentOf(s) === agent) updateLocalCommand(s, run);
  });
  cx.onEvent(onEvent);
  cx.onServerRequest(onServerRequest);
  if (chatApi) {
    chatApi.onEvent(onEvent);
    chatApi.onServerRequest(onServerRequest);
    chatApi.onStatus((status) => {
      if (!status?.agent || !chatStatus[status.agent]) return;
      chatStatus[status.agent] = { ...chatStatus[status.agent], ...status };
      renderConn();
      A.renderSidebar();
    });
    chatApi.onDown((info) => { const agent = info?.agent || 'claude'; lost(agent, `${agentName(agent)} 连接断开，本轮已中止。重连后可以继续对话。`); });
    chatApi.onSleep((info) => { const agent = info?.agent || 'claude'; lost(agent, `${agentName(agent)} 已休眠。`, { sleep: true }); });
    chatApi.status().then((result) => {
      if (!result?.ok || !result.agents) return;
      for (const [agent, status] of Object.entries(result.agents)) if (chatStatus[agent]) chatStatus[agent] = status;
      renderConn();
    }).catch(() => {});
  }
  const loadedHistory = new Set();
  // 每次连上都补齐还没拿到的数据（首次连接可能因网络抖动失败，之后的重连要能补上）
  async function onReady() {
    ready = true;
    if (usageOffline) { usageOffline = false; usage = null; renderUsage(); }
    if (!cfg.projectId) await workspaceChanged();
    const jobs = [loadSkills()];
    if (!models.length) jobs.push(loadModels().catch(() => false));
    const project = cfg.projectId;
    if (!loadedHistory.has(project)) jobs.push(loadHistory().then((ok) => { if (ok) loadedHistory.add(project); }).catch(() => {}));
    await Promise.all(jobs);
    if (!usage) { const u = await cx.request('account/rateLimits/read', {}); if (u.ok) { usage = u.result; renderUsage(); } }
    if (!models.length) {
      if (!isChat(sess(state.active))) modelPlaceholder('模型获取失败，重试中…');
      [3000, 8000, 15000, 30000].forEach((ms) => setTimeout(() => { if (ready && !models.length) loadModels().catch(() => false); }, ms));
    }
    // app-server 启动后约 6–9 秒插件技能才就绪，且不会发通知：补拉几次直到拿到
    [5000, 10000, 20000, 40000].forEach((ms) => setTimeout(() => {
      if (ready && !skills.cloud.some((k) => k.scope !== 'system')) loadSkills().then(() => { if (!menu.hidden) openMenu(); });
    }, ms));
  }
  cx.onReady(onReady);
  const lost = (agent, why, { sleep = false } = {}) => {
    if (agent === 'codex') {
      ready = false;
      if (!sleep) { usageOffline = true; renderUsage(); }
    } else if (!sleep && chatStatus[agent]) chatStatus[agent] = { ...chatStatus[agent], state: 'error', detail: why };
    for (const s of D.sessions) {
      // The VPS chat service sleeping or dropping does not stop a Windows-native chat, which runs on the PC.
      if (!s.live || agentOf(s) !== agent || (agent !== 'codex' && s.native)) continue;
      s.subscribed = false;
      if (s.busy) fail(s, why);
    }
    renderConn();
    A.renderSidebar();
  };
  cx.onDown(() => lost('codex', 'Codex 连接断开，本轮已中止。重连后可以继续对话。'));
  cx.onSleep(() => lost('codex', 'Codex 已休眠。', { sleep: true }));
  rm.status().then((st) => { if (st.codex === 'ready') onReady(); });
  workspaceChanged().catch(() => {});
  window.desk.projects.onChanged(() => workspaceChanged().catch(() => {}));
  wsApi.onChanged(() => refreshChanges());
  ta.placeholder = '向 Codex 描述任务…';
  ta.title = '/ 命令 · $ 技能 · @ 文件';
  sortSessions(); A.renderAll();
})();
