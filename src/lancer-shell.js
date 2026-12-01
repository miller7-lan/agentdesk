// The group chat in Lancer's "多任务线 · 会话过程" interface (src/vendor/lancer-process, Lancer up to 2026-11-17).
// While a group chat is open the Lancer surface covers the window; AgentDesk's own group composer is moved into
// the surface's composer slot, and moved back when the group closes or the person picks 经典界面.
//
// toFixture(...) turns AgentDesk's group records into Lancer's ProcessFixture:
//   task line (lane)   one group task; its relay is the members in the order they worked on it
//   sidebar            one group of task lines (the project's group tasks) and one of single chats; the surface shows
//                      AgentDesk's own two-level menu instead (all projects › a project's group and single chats)
//   events             every step, handoff, test, wait and acceptance, interleaved by time across task lines
//   messages           per task line: your request, the lead's plan, each member's report, and one row per event
(() => {
  const ICON = { you: 'you', lead: 'claude', claude: 'claude', codex: 'codex', grok: 'grok', antigravity: 'gemini', gemini: 'gemini', local: 'you' };
  const KIND = { checkpoint: 'checkpoint', start: 'start', commit: 'commit', review: 'review', error: 'error', retry: 'retry', wait: 'wait', test: 'test' };
  const CODE = /^[a-z][a-z0-9_]*(?::[\w./-]+)*$/;
  const time = (value) => (typeof value === 'number' ? value : Date.parse(value || '')) || 0;
  const short = (text, n) => { const value = String(text || '').replace(/\s+/g, ' ').trim(); return value.length > n ? value.slice(0, n) + '…' : value; };
  const actorOf = (role) => (role === 'claude' ? 'lead' : role || 'lead');
  const clockText = (at) => (at ? new Date(at).toTimeString().slice(0, 8) : '');

  // A step's activity record (task_activity: thinking, commands, edits, tools, searches, replies) as Lancer's step rows.
  const VERB = { thinking: 'think', message: 'think', plan: 'think', command: 'run', tool: 'run', edit: 'edit', search: 'search', error: 'run' };
  function stepsOf(eventId, activity) {
    return (activity?.items || []).flatMap((item, index) => {
      const kind = VERB[item.kind];
      if (!kind) return [];
      const id = eventId + ':s' + index;
      const failed = item.status === 'failed' || (Number.isFinite(item.exitCode) && item.exitCode !== 0);
      const status = item.status === 'running' ? '运行中' : failed ? '失败' : '';
      switch (item.kind) {
        case 'thinking': return [{ id, kind, label: '思考 · ' + short(item.text, 60), duration: '', detail: String(item.text || '') }];
        case 'message': return [{ id, kind, label: '回复 · ' + short(item.text, 60), duration: '', detail: String(item.text || '') }];
        case 'plan': return [{ id, kind, label: '计划 · ' + (item.steps || []).length + ' 项', duration: '',
          detail: (item.steps || []).map((step) => (step.done ? '✓ ' : '· ') + step.text).join('\n') }];
        case 'command': return [{ id, kind, label: String(item.command || ''), duration: status, detail: [item.cwd ? '# ' + item.cwd : '', item.output || '没有输出'].filter(Boolean).join('\n') }];
        case 'tool': return [{ id, kind, label: [item.name, short(item.input, 60)].filter(Boolean).join(' · '), duration: status, detail: String(item.output || '没有返回内容') }];
        case 'edit': return [{ id, kind, label: (item.files || []).map((file) => file.path).join('、') || '文件', duration: '', detail: item.error || (item.files || []).map((file) => file.path + (file.change ? '  ' + file.change : '')).join('\n') }];
        case 'search': return [{ id, kind, label: String(item.text || ''), duration: '', detail: String(item.text || '') }];
        case 'error': return [{ id, kind, label: '错误 · ' + short(item.text, 60), duration: '', detail: String(item.text || '') }];
        default: return [];
      }
    });
  }

  // activities: event id -> task_activity record, filled in when a row is opened (see orchestrator.js).
  function toFixture({ projectName, tasks, chats = [], memberName, describe = (code) => code, groupModel, selected, activities = {} }) {
    const words = (text) => { const value = String(text || '').trim(); if (!CODE.test(value)) return value; const said = describe(value); return said === value ? '' : said; };
    const colors = window.LancerProcess?.laneColors || ['#3B82F6', '#8B5CF6', '#10B981', '#DB2777'];
    const shown = [...tasks].sort((a, b) => time(b.createdAt) - time(a.createdAt)).slice(0, 6).reverse();
    const raw = [];      // events before global ordering
    const messages = {};
    const titles = {};
    const details = {};  // event id -> what is known about it before its activity record arrives
    const lanes = shown.map((task, index) => {
      const model = groupModel(task) || { nodes: [], lanes: [] };
      const relay = [];
      const t0 = time(task.createdAt);
      const add = (event) => raw.push({ lane: task.id, at: event.at || t0, ...event });
      const lane = messages[task.id] = [];
      lane.push({ id: task.id + ':ask', kind: 'user', at: t0, text: String(task.prompt || '') });
      add({ id: task.id + ':start', kind: 'start', actor: 'you', label: short(task.prompt, 14) || '任务', summary: String(task.prompt || '').slice(0, 200), at: t0 });
      let previous = null;
      // Dashed lines on the tree (Lancer's reference and retry edges): a handoff points back at the node whose work
      // is passed on, a step at the step it depends on (when that is not simply the node before it), and a
      // diagnosis or retry at the failure it answers.
      let lastEvent = task.id + ':start', lastWork = '', lastFail = '';
      const byStep = new Map();
      model.nodes.forEach((node, row) => {
        const actor = actorOf(node.role);
        if (!relay.includes(actor) && actor !== 'you') relay.push(actor);
        const at = time(node.at) || t0 + row + 1;
        if (previous && previous !== actor && actor !== 'you') {
          const hand = task.id + ':hand:' + row;
          add({ id: hand, kind: 'handoff', actor: previous, targetActor: actor, label: '交接 → ' + memberName(actor), summary: [node.label, node.model].filter(Boolean).join(' · '), at: at - 1,
            ...(lastWork ? { reference: lastWork } : {}) });
          lastEvent = hand;
        }
        if (actor !== 'you') previous = actor;
        const id = task.id + ':' + (node.stepId || '#' + row);
        const summary = [node.meta, words(node.summary)].filter(Boolean).join(' · ');
        const dependency = (node.dependsOn || []).map((stepId) => byStep.get(stepId)).find(Boolean);
        const links = {
          ...(dependency && dependency !== lastEvent ? { reference: dependency } : {}),
          ...(node.kind === 'retry' && lastFail ? { retryTarget: lastFail } : {}),
        };
        add({ id, kind: KIND[node.kind] || 'commit', actor, label: [node.label, words(node.detail)].filter(Boolean).join(' · '), summary: summary || node.state || '',
          running: node.state === 'running', fail: Boolean(node.fail), unverified: node.state === 'replaced', hash: node.stepId || '', at,
          evidenceModel: node.model || undefined, evidenceTimestamp: clockText(at) || undefined, step: node.stepId, ...links });
        if (node.stepId) byStep.set(node.stepId, id);
        if (node.fail) lastFail = id;
        if (actor !== 'you') lastWork = id;
        lastEvent = id;
        const said = words(node.summary);
        if (said || node.model) details[id] = [{ id: id + ':brief', kind: 'think', label: [memberName(actor), node.model].filter(Boolean).join(' · '),
          duration: '', detail: [said, node.meta].filter(Boolean).join('\n') || '还没有记录' }];
        if (node.stepId && node.summary && ['completed', 'accepted', 'failed'].includes(node.state)) {
          lane.push({ id: id + ':say', kind: 'assistant', at: at + 1, actor, text: String(node.summary) });
        }
      });
      if (task.state === 'needs_review' || task.state === 'awaiting_approval' || task.state === 'awaiting_details') relay.push('you');
      titles[task.id] = { title: memberName(relay.at(-1) || 'lead') + ' · ' + short(task.prompt, 18), branch: '#' + task.id.slice(0, 8) };
      const running = ['planning', 'running', 'applying', 'testing', 'triaging'].includes(task.state);
      return { id: task.id, name: short(task.prompt, 6) || '任务', title: String(task.prompt || ''), color: colors[index % colors.length], relay: relay.length ? relay : ['lead'],
        statusLabel: running ? undefined : task.state === 'completed' ? '已完成' : task.state === 'failed' ? '失败' : task.state === 'cancelled' ? '已取消' : undefined };
    });
    // One clock for every task line: events in time order, 0.4 apart, so lines interleave as they happened.
    raw.sort((a, b) => a.at - b.at);
    const events = raw.map((event, index) => {
      const { at, step, ...rest } = event;
      return { index, time: index * 0.4, ...rest };
    });
    const timeOf = new Map(events.map((event) => [event.id, event.time]));
    for (const [laneId, list] of Object.entries(messages)) {
      const laneEvents = events.filter((event) => event.lane === laneId && event.kind !== 'start');
      for (const event of laneEvents) {
        const steps = activities[event.id] ? stepsOf(event.id, activities[event.id]) : [];
        list.push({ id: event.id, kind: 'event', eventId: event.id, time: event.time, running: event.running, completed: !event.running,
          steps: steps.length ? steps : details[event.id] || [] });
      }
      for (const message of list) if (message.time === undefined) message.time = message.kind === 'user' ? (timeOf.get(laneId + ':start') ?? 0) : (timeOf.get(message.id.replace(/:say$/, '')) ?? 0) + 0.2;
      list.sort((a, b) => a.time - b.time);
      list.forEach((message) => { delete message.at; });
    }
    const actorIds = ['you', 'lead', 'codex', 'grok', 'antigravity', 'gemini', 'local'];
    const reel = [...new Set(events.map((event) => event.actor).filter((actor) => actor !== 'you'))];
    const statusOf = (task) => (['planning', 'running', 'applying', 'testing', 'triaging'].includes(task.state) ? 'run' : task.state === 'failed' ? 'failed' : task.state === 'completed' ? 'done' : 'q');
    const running = shown.filter((task) => statusOf(task) === 'run').length;
    return {
      nodeLabels: true,
      timelineEnd: Math.max(4, events.length * 0.4 + 1),
      laneSummary: `${lanes.length} 条任务线`,
      statusLabel: running ? `${running} 条运行中` : '空闲',
      clockLabel: new Date().toTimeString().slice(0, 8),
      recentActors: reel.length ? reel : ['lead'],
      actors: actorIds.map((id) => ({ id, name: memberName(id), short: memberName(id), icon: ICON[id] || 'you' })),
      icons: window.LancerProcess?.icons || {},
      lanes,
      sidebar: [
        { id: 'tasks', name: projectName + ' · 群聊', count: `${running}/${shown.length}`,
          sessions: [...shown].reverse().map((task) => ({ id: task.id, actor: lanes.find((lane) => lane.id === task.id)?.relay.at(-1) || 'lead',
            title: short(task.prompt, 22) || '任务', branch: '#' + task.id.slice(0, 8), status: statusOf(task), selected: task.id === selected })) },
        ...(chats.length ? [{ id: 'chats', name: '单聊', count: String(chats.length),
          sessions: chats.map((chat) => ({ id: 'chat:' + chat.id, actor: chat.agent || 'codex', title: short(chat.title, 22), branch: chat.branch || '', status: 'done' })) }] : []),
      ],
      reel: reel.length ? reel : ['lead'],
      events,
      messages,
      titles,
    };
  }

  // ---- mounting ----
  let host = null, composerHome = null, enabled = true, lastArgs = null;
  const css = () => document.getElementById('lancerProcessCss');
  const composer = () => document.getElementById('groupForm');
  function preferred() { try { return localStorage.getItem('agentdesk.lancerShell') !== 'off'; } catch { return true; } }
  enabled = preferred();

  let header = null;    // one element for the title bar's right side, kept across renders
  function headerActions(onClassic) {
    if (header) return header;
    const box = header = document.createElement('div');
    box.className = 'agentdesk-lancer-actions';
    box.innerHTML = '<button type="button" class="agentdesk-lancer-classic" title="回到原来的群聊界面">经典界面</button>';
    box.querySelector('button').addEventListener('click', onClassic);
    return box;
  }

  // Members' avatars as still images (window.AgentDeskAvatarImages, read by the bundle wherever Lancer drew a brand
  // mark or a portrait): each AgentDesk avatar is drawn once off screen and its canvas copied out.
  const MEMBERS = ['you', 'lead', 'codex', 'grok', 'antigravity', 'gemini', 'local'];
  let portraits = null, lightImages = null;
  const darkVariants = {};
  // The images the bundle reads, for the current theme.
  function themedPortraits() {
    if (!lightImages) return;
    const dark = document.documentElement.dataset.theme === 'dark';
    const images = { ...lightImages };
    if (dark) for (const [id, url] of Object.entries(darkVariants)) if (url) images[id] = url;
    window.AgentDeskAvatarImages = images;
    const name = lastArgs?.memberName || ((id) => id);
    window.AgentDeskAssistants = { version: 1, owners: {}, defaultId: 'lead', profiles: MEMBERS.filter((id) => images[id] && id !== 'you' && id !== 'local')
      .map((id) => ({ id, name: name(id), avatar: images[id] })) };
  }
  function makePortraits() {
    if (portraits || !window.AgentDeskAvatars) return portraits;
    portraits = Promise.resolve().then(async () => {
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:-4000px;top:0;pointer-events:none';
      box.innerHTML = MEMBERS.map((id) => `<span data-id="${id}">${window.AgentDeskAvatars.html(id, { size: 64, still: true, bare: true })}</span>`).join('');
      document.body.appendChild(box);
      for (let i = 0; i < 6; i += 1) await new Promise((done) => requestAnimationFrame(done));
      const images = {};
      for (const item of box.querySelectorAll('[data-id]')) {
        const canvas = item.querySelector('canvas');
        try { if (canvas && canvas.width) images[item.dataset.id] = canvas.toDataURL('image/png'); } catch {}
      }
      box.remove();
      const art = window.AgentHudArtwork || {};
      const logo = { lead: art.claude, codex: art.chatgpt, grok: art.grok, antigravity: art.antigravity, gemini: art.antigravity };
      for (const id of MEMBERS) if (!images[id] && logo[id]) images[id] = logo[id];
      // AgentDesk's drawings leave room for props (the mark sits at 0.44/0.57 of the canvas) and the logos have their
      // own margins, so each picture is trimmed to its visible pixels and centred in a square of the same padding.
      if (images.grok) darkVariants.grok = await centred(images.grok, { tint: '#e5e8ed' }).catch(() => '');
      for (const id of Object.keys(images)) images[id] = await centred(images[id]).catch(() => images[id]);
      images.brand = images.lead;
      lightImages = { ...images };
      themedPortraits();
      if (lastArgs && enabled) show(lastArgs);
    });
    return portraits;
  }

  // tint: repaint the picture in one colour (Grok's black mark gets a light copy for the dark theme).
  async function centred(url, { size = 96, pad = 0.1, tint = '' } = {}) {
    const image = new Image();
    image.src = url;
    await image.decode();
    const w = image.naturalWidth, h = image.naturalHeight;
    const source = document.createElement('canvas');
    source.width = w; source.height = h;
    const sc = source.getContext('2d', { willReadFrequently: true });
    sc.drawImage(image, 0, 0);
    const { data } = sc.getImageData(0, 0, w, h);
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
      if (data[(y * w + x) * 4 + 3] > 24) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < 0) return url;
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const scale = size * (1 - 2 * pad) / Math.max(bw, bh);
    const out = document.createElement('canvas');
    out.width = out.height = size;
    const oc = out.getContext('2d');
    oc.imageSmoothingQuality = 'high';
    oc.drawImage(source, x0, y0, bw, bh, (size - bw * scale) / 2, (size - bh * scale) / 2, bw * scale, bh * scale);
    if (tint) { oc.globalCompositeOperation = 'source-in'; oc.fillStyle = tint; oc.fillRect(0, 0, size, size); }
    return out.toDataURL('image/png');
  }


  // ---- the left side: a two-level menu (all projects › one project's group chats and single chats) ----
  // One element kept across renders; both levels stay mounted and only their lists are rewritten, so a data refresh
  // never interrupts a slide. Entering or leaving a level slides the two panels and lets the rows rise one after
  // another once; nothing plays when the system asks for reduced motion (CSS).
  //
  // nav (from orchestrator.js syncLancer):
  //   projects  [{ id, name, running, groups: [{ id, name, unread, tasks, running }], chats: [{ id, title, provider, status, time, cli }] }]
  //   project, group   the open group chat and its project
  //   members   member ids for the avatar row (hover cards via data-hover="member")
  //   openGroup(id) openChat(id) newGroup(project) newChat(project)
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const PORTRAIT = { claude: 'lead', lead: 'lead', codex: 'codex', grok: 'grok', antigravity: 'antigravity', gemini: 'antigravity' };
  const portrait = (id, size = 22) => {
    const url = window.AgentDeskAvatarImages?.[PORTRAIT[id] || id];
    return url ? `<img class="adn-av" src="${url}" alt="" width="${size}" height="${size}" draggable="false">` : `<span class="adn-av adn-av-blank" style="width:${size}px;height:${size}px"></span>`;
  };
  const STATUS = { run: '运行中', done: '完成', failed: '失败', q: '等待' };
  const NAV_ICON = {
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
    search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/></svg>',
  };
  const navState = { level: 1, project: '', group: '', query: '', nav: null, lanes: [] };
  let navEl = null;
  const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

  function navElement() {
    if (navEl) return navEl;
    const el = navEl = document.createElement('div');
    el.className = 'adn';
    el.dataset.level = '1';
    el.innerHTML = `
      <section class="adn-level adn-l1" aria-label="全部项目">
        <header class="adn-head"><span class="adn-brand"><img class="adn-brand-mark" alt="">AgentDesk</span></header>
        <label class="adn-search">${NAV_ICON.search}<input type="search" placeholder="搜索项目、群聊、单聊" aria-label="搜索项目、群聊、单聊"></label>
        <div class="adn-list" role="list"></div>
      </section>
      <section class="adn-level adn-l2" aria-label="项目">
        <header class="adn-head"><button type="button" class="adn-back" aria-label="返回全部项目">${NAV_ICON.back}<span>全部项目</span></button></header>
        <div class="adn-title"></div>
        <div class="adn-list"></div>
        <div class="adn-members" role="group" aria-label="成员"></div>
      </section>`;
    el.querySelector('.adn-search input').addEventListener('input', (event) => { navState.query = event.target.value.trim().toLowerCase(); drawL1(); });
    el.querySelector('.adn-back').addEventListener('click', () => go(1));
    el.addEventListener('click', (event) => {
      const t = event.target.closest('[data-act]');
      if (!t || !navState.nav) return;
      const nav = navState.nav, id = t.dataset.id;
      switch (t.dataset.act) {
        case 'project': navState.project = id; go(2); break;
        case 'group': if (id !== navState.group) nav.openGroup(id); break;
        case 'lane': lastArgs?.onSelectSession?.(id); break;
        case 'chat': nav.openChat(id); break;
        case 'new-group': nav.newGroup(navState.project); break;
        case 'new-chat': nav.newChat(navState.project); break;
      }
    });
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && navState.level === 2 && !event.target.closest('input')) { event.preventDefault(); go(1); }
    });
    return el;
  }

  // Slides to a level; rows of the level coming in rise one after another (once, not on data refreshes).
  function go(level, { animate = true } = {}) {
    const el = navElement();
    navState.level = level;
    if (level === 2) drawL2(); else drawL1();
    el.classList.toggle('adn-still', !animate || reduced());
    el.dataset.level = String(level);
    const panel = el.querySelector(level === 2 ? '.adn-l2' : '.adn-l1');
    if (animate && !reduced()) {
      panel.classList.remove('adn-rise');
      void panel.offsetWidth;
      panel.classList.add('adn-rise');
      clearTimeout(panel.riseTimer);
      panel.riseTimer = setTimeout(() => panel.classList.remove('adn-rise'), 900);
    }
    (level === 2 ? panel.querySelector('.adn-back') : null)?.focus({ preventScroll: true });
  }

  const rowIndex = (html, start = 0) => { let i = start; return html.replace(/<(div|button) class="adn-row/g, (m) => m.replace('class="adn-row', `style="--i:${i++}" class="adn-row`)); };

  function drawL1() {
    const el = navElement(), nav = navState.nav;
    const mark = el.querySelector('.adn-brand-mark');
    const brand = window.AgentDeskAvatarImages?.brand;
    if (brand && mark.getAttribute('src') !== brand) mark.src = brand;
    mark.hidden = !brand;
    if (!nav) return;
    const q = navState.query;
    const hit = (text) => String(text || '').toLowerCase().includes(q);
    const rows = nav.projects.filter((p) => !q || hit(p.name) || p.groups.some((g) => hit(g.name)) || p.chats.some((c) => hit(c.title))).map((p) => {
      const tasks = p.groups.reduce((sum, g) => sum + g.tasks, 0);
      const unread = p.groups.reduce((sum, g) => sum + g.unread, 0);
      return `<button type="button" class="adn-row adn-project${p.id === nav.project ? ' adn-current' : ''}" role="listitem" data-act="project" data-id="${esc(p.id)}" title="${esc(p.name)}">
        <span class="adn-ico">${NAV_ICON.folder}</span>
        <span class="adn-main"><span class="adn-name">${esc(p.name)}${p.running ? '<i class="adn-live" title="有任务在跑"></i>' : ''}</span>
        <span class="adn-sub">群聊任务 ${tasks} · 单聊 ${p.chats.length}</span></span>
        ${unread ? `<span class="adn-unread" aria-label="${unread} 条未读">${unread}</span>` : ''}<span class="adn-chev">${NAV_ICON.chev}</span></button>`;
    }).join('');
    el.querySelector('.adn-l1 .adn-list').innerHTML = rowIndex(rows) || '<p class="adn-empty">没有匹配的项目</p>';
  }

  function drawL2() {
    const el = navElement(), nav = navState.nav;
    if (!nav) return;
    const p = nav.projects.find((item) => item.id === navState.project) || nav.projects.find((item) => item.id === nav.project);
    if (!p) return;
    el.querySelector('.adn-title').innerHTML = `<span class="adn-ico">${NAV_ICON.folder}</span><span class="adn-name" title="${esc(p.name)}">${esc(p.name)}</span>`;
    const lanes = (lane) => `<div class="adn-lanes" role="list" aria-label="任务线">${lane.map((item) => `
      <button type="button" class="adn-row adn-lane${item.selected ? ' adn-on' : ''}" role="listitem" data-act="lane" data-id="${esc(item.id)}" title="${esc(item.title)}" aria-pressed="${Boolean(item.selected)}">
        <span class="adn-lane-color" style="background:${esc(item.color || 'currentColor')}"></span>${portrait(item.actor, 18)}<span class="adn-text">${esc(item.title)}</span>
        <span class="adn-state adn-state-${item.status}">${STATUS[item.status] || ''}</span></button>`).join('') || '<p class="adn-empty">还没有任务</p>'}</div>`;
    const groups = p.groups.map((g) => {
      const open = g.id === nav.group;
      return `<button type="button" class="adn-row adn-group${open ? ' adn-on' : ''}" data-act="group" data-id="${esc(g.id)}" aria-current="${open ? 'true' : 'false'}" title="${esc(g.name)}">
        <span class="adn-hash">#</span><span class="adn-text">${esc(g.name)}</span>${g.running ? '<i class="adn-live" title="有任务在跑"></i>' : ''}${g.unread ? `<span class="adn-unread">${g.unread}</span>` : ''}</button>${open ? lanes(navState.lanes) : ''}`;
    }).join('');
    const chats = p.chats.map((c) => `
      <button type="button" class="adn-row adn-chat" data-act="chat" data-id="${esc(c.id)}" title="${esc(c.title)}">
        ${portrait(c.provider, 20)}<span class="adn-dot status-${esc(c.status || 'idle')}"></span><span class="adn-text">${esc(c.title)}</span>${c.cli ? '<span class="adn-badge">CLI</span>' : ''}<span class="adn-time">${esc(c.time || '')}</span></button>`).join('');
    const html = `<div class="adn-block"><div class="adn-caption">群聊</div>${groups || '<p class="adn-empty">还没有群聊</p>'}
        <button type="button" class="adn-row adn-new" data-act="new-group">＋ 新建群聊</button></div>
      <div class="adn-block"><div class="adn-caption">单聊</div>${chats || '<p class="adn-empty">还没有单聊</p>'}
        <button type="button" class="adn-row adn-new" data-act="new-chat">＋ 新建单聊</button></div>`;
    const list = el.querySelector('.adn-l2 .adn-list');
    const scroll = list.scrollTop;
    list.innerHTML = rowIndex(html);
    list.scrollTop = scroll;
    el.querySelector('.adn-members').innerHTML = (nav.members || []).map((id) =>
      `<button type="button" class="adn-member" data-hover="member" data-member-id="${esc(id)}" aria-label="${esc(lastArgs?.memberName?.(id) || id)}">${portrait(id, 24)}</button>`).join('');
  }

  // Called on every group render. Opening a group (or switching to another one) lands on that group's project.
  function navFor(nav, data) {
    navState.nav = nav;
    navState.lanes = (data.sidebar.find((item) => item.id === 'tasks')?.sessions || []).map((session) => ({
      ...session, color: data.lanes.find((lane) => lane.id === session.id)?.color }));
    const el = navElement();
    if (nav.group !== navState.group) {
      const first = !navState.group;
      navState.group = nav.group;
      navState.project = nav.project;
      if (first || navState.level !== 2) go(2, { animate: !first && navState.level === 1 });
      else drawL2();
      drawL1();
      return el;
    }
    drawL1();
    if (navState.level === 2) drawL2();
    return el;
  }

  function show(args) {
    lastArgs = args;
    makePortraits();
    window.AgentDeskSidebarTitle = args.projectName || 'AgentDesk';
    document.documentElement.classList.toggle('dark', document.documentElement.dataset.theme === 'dark');
    themedPortraits();
    if (!enabled || !window.LancerProcess) { hide(); return; }
    if (!host) {
      host = document.createElement('div');
      host.id = 'lancerShell';
      host.className = 'enable-transparency';
      document.body.appendChild(host);
    }
    if (css()) css().disabled = false;
    document.body.classList.add('lancer-mode');
    host.hidden = false;
    const form = composer();
    if (form && !composerHome) composerHome = { parent: form.parentElement, next: form.nextSibling };
    const data = toFixture(args);
    const lane = data.lanes.some((item) => item.id === args.selected) ? args.selected : data.lanes.at(-1)?.id || 'all';
    window.LancerProcess.render(host, {
      data, lane, time: data.timelineEnd + 1, composer: form,
      headerActions: headerActions(() => { setEnabled(false); }),
      ...(args.nav ? { sidebar: navFor(args.nav, data) } : {}),
      onSelectSession: (id) => args.onSelectSession?.(id),
      onSelectLane: (id) => args.onSelectLane?.(id),
      onSelectEvent: (id) => args.onSelectEvent?.(id),
      onToggle: (id, open) => args.onToggle?.(id, open),
      sessionKey: args.sessionKey || 'agentdesk',
    });
    // React renders on its own schedule; the composer goes into its slot once the slot exists (again after a
    // switch back from 经典界面, when the slot itself did not change).
    requestAnimationFrame(() => {
      const slot = host.querySelector('.agentdesk-composer-slot');
      if (form && slot && form.parentElement !== slot) slot.appendChild(form);
    });
  }

  function hide() {
    if (!host || host.hidden) return;
    host.hidden = true;
    document.documentElement.classList.remove('dark');
    document.body.classList.remove('lancer-mode');
    if (css()) css().disabled = true;
    const form = composer();
    if (form && composerHome?.parent && form.parentElement !== composerHome.parent) composerHome.parent.insertBefore(form, composerHome.next?.parentElement === composerHome.parent ? composerHome.next : null);
  }

  function setEnabled(value) {
    enabled = value;
    try { localStorage.setItem('agentdesk.lancerShell', value ? 'on' : 'off'); } catch {}
    if (value && lastArgs) show(lastArgs); else hide();
    document.dispatchEvent(new CustomEvent('agentdesk:lancer-shell', { detail: { enabled: value } }));
  }

  // A theme switch repaints the surface: Lancer's dark class, and the avatars that have a dark-theme copy.
  new MutationObserver(() => { if (host && !host.hidden && lastArgs) show(lastArgs); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  window.AgentDeskLancer = { toFixture, show, hide, setEnabled, get enabled() { return enabled; } };
})();
