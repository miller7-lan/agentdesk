// AgentDesk's window: Lancer's "多任务线 · 会话过程" interface (src/vendor/lancer-process, Lancer up to 2026-11-17) is the
// only interface (0.8.2 removed the classic one). The left side is AgentDesk's two-level menu (all projects › one
// project's group and single chats). A group chat shows its task lines, conversation and task tree, with AgentDesk's
// group composer moved into the surface's composer slot; a single chat (or nothing open) shows the classic centre and
// workspace panel in the middle instead (showDirect). Classic elements are borrowed and put back on hide.
//
// toFixture(...) turns AgentDesk's group records into Lancer's ProcessFixture:
//   task line (lane)   one group task; its relay is the members in the order they worked on it
//   sidebar            kept in the data (upstream reads it); the screen shows the two-level menu instead
//   events             every step, handoff, test, wait and acceptance, interleaved by time across task lines
//   messages           per task line: your request, the lead's plan, each member's report, and one row per event
(() => {
  // 0.9.7: scroll positions inside the surface's slots, recorded as the person scrolls. Lancer recreates a slot about
  // once a second and moves our panel into the new one, which resets its scroll; the bundle (bundle-patches.mjs) puts
  // these positions back after the move. A detached element reports 0, so those readings are ignored.
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && typeof Element === 'function' && !window.AgentDeskScrolled) {
    const scrolled = window.AgentDeskScrolled = new Map();
    document.addEventListener('scroll', (event) => {
      const element = event.target;
      if (!(element instanceof Element) || !element.isConnected || !element.closest('[data-agentdesk-owned]')) return;
      scrolled.delete(element);
      scrolled.set(element, [element.scrollTop, element.scrollLeft]);
      if (scrolled.size > 40) scrolled.delete(scrolled.keys().next().value);
    }, { capture: true, passive: true });
  }
  const ICON = { you: 'you', lead: 'claude', claude: 'claude', codex: 'codex', grok: 'grok', antigravity: 'gemini', gemini: 'gemini', local: 'you' };
  // lanes.js node kinds → Lancer glyphs. A kind missing here was drawn as a plain commit dot, so 改派 (handoff), 换模型
  // (switch) and the lead's passing acceptance (done) never showed as what they were.
  const NOT_STARTED = new Set(['queued', 'pending', 'proposed']);
  // Steps that have not started have no time yet: they go after everything that has, in plan order, with no clock.
  const NOT_YET = 4e15;
  const KIND = { checkpoint: 'checkpoint', start: 'start', commit: 'commit', review: 'review', rework: 'rework', merge: 'merge', error: 'error', retry: 'retry',
    wait: 'wait', test: 'test', done: 'done', handoff: 'handoff', switch: 'switch', artifact: 'artifact', fork: 'fork' };
  const CODE = /^[a-z][a-z0-9_]*(?::[\w./-]+)*$/;
  const time = (value) => (typeof value === 'number' ? value : Date.parse(value || '')) || 0;
  // What the person typed: a follow-up carries the earlier attempt for the lead (orchestrator.js groupDraft, retry), which
  // is not shown as if the person had written it.
  const typed = (text) => String(text || '').split(/\n\n(?:上次任务（|（上一次没完成：)/)[0].trim();
  // 0.9.3: a task line is titled by its newest real request, not by the first one: a new request sent while an old
  // line was selected joins that line, and its old title hid what was running. 继续 / 让组长重新来 keep the line's title.
  const FOLLOW_UP = /^(?:继续|接着做|接着|重新来|让组长重新来|重试|再试一次|continue)[。.!！\s]*$/i;
  const lineTitle = (root, chain) => {
    const real = [...chain].reverse().find((task) => { const text = typed(task.prompt); return text && !FOLLOW_UP.test(text); });
    return short(typed((real || root).prompt), 22) || '任务';
  };
  const short = (text, n) => { const value = String(text || '').replace(/\s+/g, ' ').trim(); return value.length > n ? value.slice(0, n) + '…' : value; };
  const dispatchStepKey = (item) => item.taskId + ':' + item.stepId;
  const actorOf = (role) => (role === 'claude' ? 'lead' : role || 'lead');
  const clockText = (at) => (at > 1e12 && at < NOT_YET ? new Date(at).toTimeString().slice(0, 8) : '');
  // Members' reports are Markdown written on VPS2: links point into VPS2's working trees (file:///var/lib/agentdesk-
  // orchestrator/worktrees/<task>/<step>/path#L9) and bold markers show as asterisks here. Keep the words and the path
  // inside the project.
  const WORKTREE = /(?:file:\/\/)?\/var\/lib\/agentdesk-orchestrator\/worktrees\/[0-9a-f-]{36}\/[^/\s)]+\//g;
  const readable = (text) => String(text || '')
    .replace(/\[([^\]]+)\]\((?:file:\/\/)?\/var\/lib\/agentdesk-orchestrator\/[^)]*\)/g, '$1')
    .replace(WORKTREE, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1');

  // A step's activity record (task_activity: thinking, commands, edits, tools, searches, replies) as Lancer's step rows.
  const VERB = { thinking: 'think', message: 'think', plan: 'think', command: 'run', tool: 'run', edit: 'edit', search: 'search', error: 'run', compaction: 'think' };
  function stepsOf(eventId, activity) {
    return window.AgentDeskLanes.mergeRuns((activity?.items || []).flatMap((item, index) => {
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
        case 'command':
        case 'tool': { const line = window.AgentDeskLanes.workLine(item); return [{ id, kind, label: short(line.label, 90), duration: status, detail: line.detail }]; }
        case 'edit': return [{ id, kind, label: (item.files || []).map((file) => file.path).join('、') || '文件', duration: '', detail: item.error || (item.files || []).map((file) => file.path + (file.change ? '  ' + file.change : '')).join('\n') }];
        case 'search': return [{ id, kind, label: String(item.text || ''), duration: '', detail: String(item.text || '') }];
        case 'error': return [{ id, kind, label: '错误 · ' + short(item.text, 60), duration: '', detail: String(item.text || '') }];
        case 'compaction': return [{ id, kind, label: ')( 上下文压缩 · ' + short(item.text, 60), duration: '', detail: String(item.text || '') }];
        default: return [];
      }
    }));
  }

  // A running member's latest work as a live message (refreshed every few seconds, orchestrator.js lancerLive): the
  // last few commands, edits and tool calls, then what it last said or thought, like the earlier group view showed it.
  const ICONS = { command: '▶', tool: '⚙', edit: '✎', search: '🔍' };
  function liveText(activity) {
    const items = activity?.items || [];
    const work = items.filter((item) => ICONS[item.kind]).slice(-6).map((item) => {
      const failed = item.status === 'failed' || (Number.isFinite(item.exitCode) && item.exitCode !== 0);
      const state = item.status === 'running' || item.status === 'in_progress' ? '（运行中）' : failed ? '（失败）' : '';
      switch (item.kind) {
        case 'command': return `${ICONS.command} ${short(window.AgentDeskLanes.workLine(item).label, 120)}${state}`;
        case 'edit': return `${ICONS.edit} 修改 ${short((item.files || []).map((file) => file.path).join('、'), 120)}`;
        case 'search': return `${ICONS.search} ${short(item.text, 120)}`;
        default: return `${ICONS.tool} ${short(window.AgentDeskLanes.workLine(item).label, 120)}${state}`;
      }
    });
    const said = [...items].reverse().find((item) => item.kind === 'message' || item.kind === 'thinking');
    const lines = [...work];
    if (said?.text) lines.push((said.kind === 'thinking' ? '思考：' : '') + short(said.text, 200));
    if (!lines.length) return '';
    return (activity.dropped ? `（前面还有 ${activity.dropped} 条）\n` : '') + lines.join('\n');
  }

  // Each member's colour on the task tree (the avatar's main colour: Claude orange, Codex green, Antigravity blue-purple,
  // Grok grey so it shows in both themes).
  // 0.9.6: the AI company's mark in front of each member's tag (transparent SVGs, src/avatar-assets, LobeHub MIT).
  const LOGO = { lead: 'claude', claude: 'claude', codex: 'codex', grok: 'grok', antigravity: 'antigravity', gemini: 'gemini' };
  const logoUrl = (actor) => {
    const name = LOGO[actor];
    if (!name) return undefined;
    const dark = typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark';
    return './avatar-assets/' + name + (['codex', 'grok'].includes(name) ? (dark ? '-dark' : '-light') : '') + '.svg';
  };
  const MEMBER_COLOR = { lead: '#D97757', claude: '#D97757', codex: '#10A37F', grok: '#6B7280', antigravity: '#6366F1', gemini: '#4285F4', local: '#64748B' };

  // activities: event id -> task_activity record, filled in when a row is opened (see orchestrator.js).
  // Lanes are the AIs of the group: one line per member (the lead first) showing everything it ran across the group's
  // recent tasks. Your requests and the lead's planning sit on the lead's line; a handoff, a dependency or a retry is
  // a dashed line to the other member's node.
  // What the person expanded or collapsed in a transcript (key -> open), kept across the 2.5 s refreshes.
  const transcriptOpen = new Map();
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('toggle', (event) => {
    const box = event.target;
    if (box?.matches?.('details[data-vt]')) transcriptOpen.set(box.dataset.vt, box.open);
  }, true);

  function toFixture({ projectName, tasks, chats = [], memberName, describe = (code) => code, groupModel, selected, activities = {}, dispatch }) {
    // Error codes read as words: a bare code is described, a code before a message ("cli_exit_1: Error: …") keeps
    // the message and drops or describes the code.
    const words = (text) => {
      const value = String(text || '').trim();
      if (CODE.test(value)) return describe(value) || value;
      const coded = /^([a-z][a-z0-9_]*): ([\s\S]+)$/.exec(value);
      if (!coded) return value;
      const said = describe(coded[1]);
      return said && said !== coded[1] ? said + '：' + coded[2] : coded[2];
    };
    const dispatchItems = (dispatch?.items || []).filter((item) => item.t === 'dispatch-step');
    const dispatchTasks = new Set(dispatchItems.map((item) => item.taskId));
    const recent = [...tasks].sort((a, b) => time(b.createdAt) - time(a.createdAt));
    const shown = recent.filter((task, index) => index < 6 || dispatchTasks.has(task.id)).reverse();
    const dispatchKeys = new Set(dispatchItems.map(dispatchStepKey));
    const dispatchSnaps = new Map(dispatchItems.map((item) => [dispatchStepKey(item), item.snap]));
    // A follow-up ("继续", 让组长重新来) is a new task on VPS2 but the same conversation for the person: it joins the line
    // of the task it answers (replyTo) instead of showing up as one more line, under that first request's title.
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const rootOf = (task) => { let at = task; const seen = new Set(); while (at.replyTo && byId.has(at.replyTo) && !seen.has(at.id)) { seen.add(at.id); at = byId.get(at.replyTo); } return at; };
    const lines = new Map();
    for (const task of [...tasks].sort((a, b) => time(a.createdAt) - time(b.createdAt))) {
      const root = rootOf(task);
      const line = lines.get(root.id) || { root, tasks: [] };
      line.tasks.push(task);
      lines.set(root.id, line);
    }
    const laneOf = (actor) => 'ai:' + (!actor || actor === 'you' ? 'lead' : actor);
    const raw = [];      // events before global ordering
    const rows = [];     // conversation rows (your requests, members' reports) with their lane, before ordering
    const details = {};  // event id -> what is known about it before its activity record arrives
    const stats = new Map();   // lane -> { actor, running, failed, steps }
    const stat = (actor) => { const lane = laneOf(actor); if (!stats.has(lane)) stats.set(lane, { actor: lane.slice(3), running: false, failed: false, steps: 0, made: [] }); return stats.get(lane); };
    stat('lead');
    for (const task of shown) {
      const model = groupModel(task) || { nodes: [], lanes: [] };
      const t0 = time(task.createdAt);
      const add = (event) => raw.push({ at: event.at || t0, ...event, lane: laneOf(event.actor) });
      // 让组长重新来 sends the first request again (with why it failed, for the lead): shown as a retry, not as the
      // same message twice.
      const retry = Boolean(task.replyTo) && /\n\n（上一次没完成：/.test(String(task.prompt || ''));
      rows.push({ lane: laneOf('lead'), id: task.id + ':ask', kind: 'user', at: t0, after: task.id + ':start', text: retry ? '让组长重新来' : typed(task.prompt), timestampLabel: clockText(t0) });
      // 0.9.9: what the person sent to this task later (继续, answers to the lead, a change of direction), at its time.
      for (const [i, message] of (task.userLog || []).entries()) {
        const at = time(message.at);
        if (message.text && at) rows.push({ lane: laneOf('lead'), id: task.id + ':said:' + i, kind: 'user', at, placeAt: at, text: typed(message.text), timestampLabel: clockText(at) });
      }
      add({ id: task.id + ':start', kind: 'start', actor: 'you', label: retry ? '你 · 重新来' : '你 · ' + (short(typed(task.prompt), 40) || '任务'), summary: typed(task.prompt).slice(0, 200), at: t0 });
      if (task.prompt) details[task.id + ':start'] = [{ id: task.id + ':ask-detail', kind: 'think', label: '你的需求', duration: '', detail: typed(task.prompt) }];
      let lastEvent = task.id + ':start', lastPlan = lastEvent;
      const byStep = new Map(), lastFailure = new Map(), lastAttempt = new Map(), lastStart = new Set();
      const ordered = [...model.nodes, ...(model.checks || [])].map((node, row) => ({ node, row, at: NOT_STARTED.has(node.state) ? NOT_YET + row : time(node.at) }));
      ordered.sort((a, b) => (a.at || Infinity) - (b.at || Infinity) || a.row - b.row);
      for (const { node, row, at: stamp } of ordered) {
        if (node.label === '组长答复' && !node.stepId) continue; // The full answer below supplies its event and message.
        const actor = node.memberStep ? node.role : actorOf(node.role);
        const at = stamp || Math.max(t0, time(task.updatedAt)) + row + 1;
        const id = task.id + ':' + (node.recordId || node.stepId || '#' + row);
        const stepKey = node.stepId || node.historyStep;
        const starts = stepKey && (node.kind === 'start' || node.state === 'running');
        const final = node.stepId && !starts && lastStart.has(stepKey);
        const previous = starts && lastAttempt.get(stepKey);
        // The hand-over comes from the dependency that finished last (the review or rework just before), not the
        // first one listed, which drew long lines back to the start of the task.
        const origins = final ? [] : previous ? [previous] : (node.dependsOn || []).map((stepId) => byStep.get(stepId)).filter(Boolean)
          .sort((a, b) => b.at - a.at);
        if (!final && (node.stepId || node.dependsOn) && !origins.length && !node.dependsOn?.length) origins.push({ id: lastPlan, actor: 'lead' });
        const origin = origins.find((entry) => entry.actor !== actor);
        if (origin && origin.actor !== actor && actor !== 'you' && !['queued', 'pending', 'proposed', 'skipped'].includes(node.state)) {
          const hand = task.id + ':hand:' + row;
          add({ id: hand, kind: 'handoff', actor: origin.actor, targetActor: actor, label: '交接 → ' + memberName(actor),
            summary: [node.label, node.model].filter(Boolean).join(' · '), at: at - 1, reference: origin.id });
        }
        const summary = [node.meta, short(words(node.summary), 220)].filter(Boolean).join(' · ');
        const retryTarget = node.kind === 'retry' && lastFailure.get(stepKey);
        // Not started yet (排队/待定): drawn faded, with no line to it (2026-12-03 08.37.08).
        const pending = NOT_STARTED.has(node.state);
        add({ id, kind: KIND[node.kind] || 'commit', actor, label: [node.label, words(node.detail)].filter(Boolean).join(' · '), summary: summary || node.state || '',
          running: node.state === 'running', fail: Boolean(node.fail), unverified: node.state === 'replaced', hash: stepKey || '', at,
          evidenceModel: node.model || undefined, evidenceTimestamp: clockText(at) || undefined,
          ...(pending && { pending: true }), ...(origin && !pending && { reference: origin.id }), ...(retryTarget && { retryTarget }), ...(node.switchTo && { switchTo: node.switchTo }) });
        const lane = stat(actor);
        if (node.stepId && actor !== 'you') lane.steps += 1;
        if (node.state === 'running') lane.running = true;
        if (node.fail && !node.recovered) lane.failed = true;
        else if (node.fail || node.rework) lane.made.push(node);
        if (node.stepId) byStep.set(node.stepId, { id, actor, at });
        if (starts) lastStart.add(stepKey);
        if (starts || (stepKey && ['retry', 'error', 'handoff', 'switch'].includes(node.kind))) lastAttempt.set(stepKey, { id, actor });
        if (!node.recordId && !node.stepId && node.kind === 'checkpoint') lastPlan = id;
        if (node.fail && stepKey) lastFailure.set(stepKey, id);
        lastEvent = id;
        const said = readable(words(node.summary));
        if (said || node.model) details[id] = [{ id: id + ':brief', kind: node.fail ? 'run' : 'think', label: [memberName(actor), node.model].filter(Boolean).join(' · '),
          duration: node.fail ? '失败' : '', detail: [said, node.meta].filter(Boolean).join('\n') || '还没有记录' }];
        if (node.stepId && said && ['completed', 'accepted', 'failed'].includes(node.state)) {
          // A member's finished step reads as a card (目标/结果/改动/要你做); its full report stays in the node's details.
          const card = node.memberStep && !node.fail && window.AgentDeskLanes?.stepCard?.({ ...node, output: node.output || said });
          rows.push({ lane: laneOf(actor), id: id + ':say', kind: 'assistant', at: at + 1, after: id, actor, text: card || said, timestampLabel: clockText(at) });
        }
      }
      const roundAnswer = [...(task.plan?.rounds || [])].reverse().find((r) => r?.answer)?.answer;
      const answerText = task.answer || roundAnswer || (task.state === 'completed' && !rows.some((r) => r.id.startsWith(task.id + ':') && r.kind === 'assistant') ? task.summary : '');
      if (answerText) {
        const ansId = task.id + ':answer';
        const ansAt = time(task.updatedAt) || t0 + model.nodes.length + 2;
        const cleanAnswer = readable(answerText);
        add({ id: ansId, kind: 'commit', actor: 'lead', label: '组长答复', summary: cleanAnswer.slice(0, 120), at: ansAt });
        details[ansId] = [{ id: ansId + ':reply', kind: 'think', label: '组长答复', duration: '', detail: cleanAnswer }];
        rows.push({ lane: laneOf('lead'), id: ansId + ':say', kind: 'assistant', at: ansAt + 1, after: ansId, actor: 'lead', text: cleanAnswer, timestampLabel: clockText(ansAt) });
        stat('lead').steps += 1;
      } else if (task.state === 'failed' && task.error && !rows.some((r) => r.id.startsWith(task.id + ':') && r.kind === 'assistant')) {
        // A known failure in words first (e.g. a folder that is gone), else the error code translated, else as it came.
        const raw = String(task.error);
        const said = describe(raw);
        const errText = said && said !== raw ? readable(said) : words(task.error) || readable(raw);
        if (errText) {
          const errId = task.id + ':err';
          const errAt = time(task.updatedAt) || t0 + model.nodes.length + 2;
          rows.push({ lane: laneOf('lead'), id: errId + ':say', kind: 'assistant', at: errAt + 1, after: lastEvent, actor: 'lead', text: errText, timestampLabel: clockText(errAt) });
        }
      }
    }
    // One clock for every line: events in time order, 0.4 apart, so the members' work interleaves as it happened.
    raw.sort((a, b) => a.at - b.at);
    const clocks = new Map(raw.map((event) => [event.id, clockText(event.at)]));
    const events = raw.map((event, index) => { const { at, ...rest } = event; return { index, time: index * 0.4, ...rest }; });
    const timeOf = new Map(events.map((event) => [event.id, event.time]));
    // A later message sits just before the first event that came after it (or after the last one).
    for (const row of rows) {
      if (row.placeAt === undefined) continue;
      const next = raw.find((event) => event.at > row.placeAt);
      row.after = next ? next.id : raw.at(-1)?.id;
      row.tail = !next;
    }
    // The lead first, then members in the order they first worked.
    const order = ['ai:lead', ...new Set(events.map((event) => event.lane).filter((lane) => lane !== 'ai:lead'))].filter((lane) => stats.has(lane));
    const colors = window.LancerProcess?.laneColors || ['#3B82F6', '#8B5CF6', '#10B981', '#DB2777'];
    const lanes = order.map((laneId, index) => {
      const { actor, running, failed, steps, made } = stats.get(laneId);
      const note = window.AgentDeskLanes?.recoveredNote?.(made) || '';
      return { id: laneId, name: memberName(actor), logo: logoUrl(actor), title: memberName(actor) + ' 的运行情况', color: MEMBER_COLOR[actor] || colors[index % colors.length], relay: [actor],
        statusLabel: running ? undefined : failed ? '有失败' : [shown.at(-1)?.state === 'completed' ? '完成' : steps ? steps + ' 步' : '空闲', note].filter(Boolean).join(' · ') };
    });
    const messages = {};
    const titles = {};
    for (const laneId of order) {
      const { actor, steps } = stats.get(laneId);
      titles[laneId] = { title: memberName(actor) + ' · 运行情况', branch: steps ? steps + ' 步' : '' };
      const list = rows.filter((row) => row.lane === laneId).map(({ lane, after, at, placeAt, tail, ...row }) => ({ ...row, time: (timeOf.get(after) ?? 0) + (row.kind === 'user' ? (tail ? 0.15 : -0.1) : 0.2) }));
      for (const event of events.filter((item) => item.lane === laneId)) {
        // The group chat shows the steps only; how a member worked (commands, reads, tool calls) is in its dispatch
        // conversation (2026-12-03 08.35.36: an opened row listed dozens of 读取文件 / BASE=… lines).
        const steps = dispatch && activities[event.id] && !window.AgentDeskTranscript ? stepsOf(event.id, activities[event.id]) : [];
        list.push({ id: event.id, kind: 'event', eventId: event.id, time: event.time, running: event.running, completed: !event.running,
          timestampLabel: clocks.get(event.id) || '', steps: [...(details[event.id] || []), ...steps] });
      }
      // Live work of running steps: on the member's own line and on the lead's (the lane shown by default).
      for (const event of events.filter((item) => dispatch && !window.AgentDeskTranscript && item.running && activities[item.id] && (item.lane === laneId || laneId === 'ai:lead'))) {
        const text = liveText(activities[event.id]);
        if (text) list.push({ id: event.id + ':live', kind: 'assistant', actor: event.actor, running: true, time: event.time + 0.3,
          text: (laneId === event.lane ? '' : memberName(event.actor) + ' 正在做：\n') + text, timestampLabel: '实时' });
      }
      list.sort((a, b) => a.time - b.time);
      messages[laneId] = list;
    }
    let dispatchEventIds;
    if (dispatch) {
      dispatchEventIds = new Set(events.filter((event) => {
        if (event.actor !== dispatch.provider || !event.hash) return false;
        const key = event.id.slice(0, event.id.indexOf(':')) + ':' + event.hash;
        if (!dispatchKeys.has(key)) return false;
        if (event.evidenceModel) return String(event.evidenceModel) === String(dispatch.model || '');
        // The group's task list (status summaries, refreshed every few seconds) carries no step models, so its
        // nodes have none: the log showed, then vanished at the next refresh (screenshot 2026-12-03 08.23.11).
        // Without a model the step belongs here when this conversation still holds it (not moved to another model).
        const snap = dispatchSnaps.get(key);
        return event.kind === 'retry' || event.label.startsWith('改派') ||
          Boolean(snap && snap.state !== 'switched' && String(snap.model || '') === String(dispatch.model || ''));
      }).map((event) => event.id));
      for (const key of Object.keys(messages)) {
        messages[key] = messages[key].filter((row) => dispatchEventIds.has(row.eventId || row.id.replace(/:(?:say|live)$/, '')));
      }
      const lane = laneOf(dispatch.provider);
      messages[lane] ||= [];
      for (const item of dispatchItems) {
        const id = dispatchStepKey(item), snap = item.snap || {};
        const event = events.find((entry) => dispatchEventIds.has(entry.id) && entry.id.startsWith(item.taskId + ':') && entry.hash === item.stepId);
        const at = event?.time ?? (NOT_STARTED.has(snap.state) ? 1e6 : 0);
        // Each dispatch at its own step's time: a step that has not started yet says so instead of showing the
        // task's creation time (all briefs read 08:02:29, screenshot 2026-12-03 08.23.11).
        const timestampLabel = NOT_STARTED.has(snap.state) ? '未开始' : clocks.get(event?.id) || clockText(time(snap.startedAt)) || clockText(time(item.at));
        if (snap.brief) messages[lane].push({ id: id + ':assigned', kind: 'assistant', actor: 'lead', time: at - 0.2, timestampLabel, text: '**组长派遣**\n\n' + window.AgentDeskLanes.reworkBrief(snap.brief) });
        for (const [i, guide] of (snap.guidance || []).entries()) {
          // At the time it was said (after the member's earlier work, not before its brief). The lead's automatic wake
          // (a command that hung) reads as the lead's, not as the person's guidance.
          const said = time(guide.at || guide.time);
          const row = { id: id + ':guidance:' + i, time: Number.isFinite(said) && said > at ? said : at - 0.1,
            timestampLabel: clockText(said) || timestampLabel };
          if (guide.kind === 'handback' || /^The person took this step over/.test(String(guide.text))) {
            messages[lane].push({ ...row, kind: 'assistant', actor: 'lead', text: '**接管交还**\n\n你在终端里接管过这一步，已交还；成员在同一个会话里接着做完。' + (guide.note ? '\n\n你的说明：' + guide.note : '') });
            continue;
          }
          messages[lane].push(guide.from === 'auto'
            ? { ...row, kind: 'assistant', actor: 'lead', text: '**主控自动唤醒**\n\n' + String(guide.text).replace(/^（主控）/, '') }
            : { ...row, kind: 'user', text: guide.text });
        }
        if (snap.state === 'switched') {
          messages[lane].push({ id: id + ':switched', kind: 'assistant', actor: dispatch.provider, time: at + 0.1, timestampLabel,
            text: [words(snap.error), '已改派 → ' + memberName(snap.switchedRole || dispatch.provider), snap.switchedTo].filter(Boolean).join(' · ') });
        }
        // The member's whole working record, drawn the way its own CLI draws it (vendor-transcript.js; 2026-12-03 09.17
        // 「以官方为准」): live while it runs, kept after it ends, the person's expanded/collapsed choices kept across refreshes.
        const record = activities[item.taskId + ':' + item.stepId];
        const transcript = window.AgentDeskTranscript && snap.state !== 'switched' && (record?.items?.length || snap.state === 'running')
          ? window.AgentDeskTranscript.render(dispatch.provider, record, { key: id, open: transcriptOpen, running: snap.state === 'running', md: window.__live?.md })
          : '';
        if (transcript) messages[lane].push({ id: id + ':transcript', kind: 'assistant', actor: dispatch.provider, time: at + 0.15, timestampLabel,
          running: snap.state === 'running', text: '', html: transcript, transcript: true });
        if (!event && snap.output) messages[lane].push({ id: id + ':output', kind: 'assistant', actor: dispatch.provider, time: at + 0.2, timestampLabel, text: snap.report ? window.AgentDeskLanes.stepCard(snap) : readable(snap.output) });
      }
      messages[lane].sort((a, b) => a.time - b.time);
      titles[lane] = { title: dispatch.shortTitle || dispatch.title || memberName(dispatch.provider), branch: '群聊派遣记录' };
    }
    const actorIds = ['you', 'lead', 'codex', 'grok', 'antigravity', 'gemini', 'local'];
    const reel = [...new Set(events.map((event) => event.actor).filter((actor) => actor !== 'you'))];
    const statusOf = (task) => (['planning', 'running', 'applying', 'testing', 'triaging'].includes(task.state) ? 'run' : task.state === 'failed' ? 'failed'
      : task.state === 'completed' ? 'done' : task.state === 'needs_review' ? 'review' : task.state === 'cancelled' ? 'cancelled'
      : String(task.state).startsWith('awaiting') ? 'wait' : 'q');
    const running = shown.filter((task) => statusOf(task) === 'run').length;
    // Lead briefs, member report cards and replies are Markdown; render them with the app's escaping md().
    const md = window.__live?.md;
    if (md) for (const list of Object.values(messages)) for (const row of list || []) {
      if ((row.kind === 'assistant' || row.kind === 'user') && !row.running && typeof row.text === 'string' &&
          /\*\*|`|^\s*(?:[-*]|\d+\.)\s|\n/m.test(row.text)) row.html = md(row.text);
    }
    return {
      nodeLabels: true,
      timelineEnd: Math.max(4, events.length * 0.4 + 1),
      // 0.9.3: nodes are spread over the canvas height; give each event at least ~36 px so retries and red dots stop
      // piling up on long tasks (the tree scrolls instead).
      minimumGraphHeight: events.length * 36 + 60,
      laneSummary: `${lanes.length} 位成员`,
      statusLabel: running ? `${running} 个任务运行中` : '空闲',
      clockLabel: new Date().toTimeString().slice(0, 8),
      recentActors: reel.length ? reel : ['lead'],
      actors: actorIds.map((id) => ({ id, name: memberName(id), short: memberName(id), icon: ICON[id] || 'you' })),
      icons: window.LancerProcess?.icons || {},
      lanes,
      // Kept for upstream parts that read it; the screen's left side is AgentDesk's own menu.
      sidebar: [
        { id: 'tasks', name: projectName + ' · 群聊', count: `${running}/${shown.length}`,
          sessions: [...lines.values()].sort((a, b) => time(b.tasks.at(-1).createdAt) - time(a.tasks.at(-1).createdAt)).slice(0, 6).map(({ root, tasks: chain }) => {
            const last = chain.at(-1);
            return { id: last.id, actor: 'lead', title: lineTitle(root, chain), branch: '#' + last.id.slice(0, 8),
              status: statusOf(last), selected: chain.some((task) => task.id === selected), count: chain.length };
          }) },
        ...(chats.length ? [{ id: 'chats', name: '单聊', count: String(chats.length),
          sessions: chats.map((chat) => ({ id: 'chat:' + chat.id, actor: chat.agent || 'codex', title: short(chat.title, 22), branch: chat.branch || '', status: 'done' })) }] : []),
      ],
      reel: reel.length ? reel : ['lead'],
      events,
      messages,
      titles,
      dispatchEventIds,
    };
  }

  // ---- mounting ----
  let host = null, composerHome = null, lastArgs = null, laneChoice = '';
  // ← / → step through the members in the title-bar reel order (outside text fields, dialogs and single chats).
  let shown = null;
  if (typeof window.addEventListener === 'function') window.addEventListener('keydown', (event) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    const target = event.target;
    if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '') || document.querySelector('dialog[open]')) return;
    if (!host || host.hidden || !shown || shown.direct || shown.dispatch || !lastArgs) return;
    const { data, lane } = shown;
    const actorOf = (id) => data.lanes.find((item) => item.id === id)?.relay?.[0];
    const order = data.reel.filter((actor) => data.lanes.some((item) => item.relay?.[0] === actor));
    const at = Math.max(0, order.indexOf(actorOf(lane)));
    const next = order[at + (event.key === 'ArrowRight' ? 1 : -1)];
    const target2 = next && data.lanes.find((item) => item.relay?.[0] === next);
    if (!target2) return;
    event.preventDefault();
    laneChoice = target2.id;
    lastArgs.onSelectLane?.(target2.id);
    show(lastArgs);
  });
  const css = () => document.getElementById('lancerProcessCss');
  const composer = () => document.getElementById('groupForm');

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
      if (lastArgs) show(lastArgs);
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
  const STATUS = { run: '运行中', done: '完成', failed: '失败', review: '待审', cancelled: '已取消', wait: '等你', q: '排队' };
  const NAV_ICON = {
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
    search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/></svg>',
  };
  const navState = { level: 1, project: '', group: '', query: '', nav: null, lanes: [] };
  let navEl = null, navBox = null;   // navBox holds the menu (navEl) and the footer below it
  const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

  function navElement() {
    if (navEl) return navEl;
    const el = navEl = document.createElement('div');
    el.className = 'adn';
    el.dataset.level = '1';
    el.innerHTML = `
      <section class="adn-level adn-l1" aria-label="全部项目">
        <header class="adn-head"><span class="adn-brand"><img class="adn-brand-mark" alt="">AgentDesk</span><span class="adn-head-actions"></span></header>
        <label class="adn-search">${NAV_ICON.search}<input type="search" placeholder="搜索项目、群聊、单聊" aria-label="搜索项目、群聊、单聊"></label>
        <div class="adn-list" role="list"></div>
      </section>
      <section class="adn-level adn-l2" aria-label="项目">
        <header class="adn-head"><button type="button" class="adn-back" aria-label="返回全部项目">${NAV_ICON.back}<span>全部项目</span></button></header>
        <div class="adn-title"></div>
        <div class="adn-list"></div>
        <div class="adn-members" role="group" aria-label="成员"></div>
      </section>`;
    // Below both levels: the classic sidebar's quota meters and its footer buttons (工作区、诊断、更新、主控线路、外观、
    // 深浅色), borrowed while the surface shows and put back on hide (borrow/giveBack below).
    const foot = document.createElement('div');
    foot.className = 'adn-foot';
    navBox = document.createElement('div');
    navBox.className = 'adn-box';
    navBox.append(el, foot);
    el.querySelector('.adn-search input').addEventListener('input', (event) => { navState.query = event.target.value.trim().toLowerCase(); drawL1(); });
    el.querySelector('.adn-back').addEventListener('click', () => go(1));
    el.addEventListener('click', (event) => {
      if (event.target.closest('.rename-input')) return;
      const t = event.target.closest('[data-act]');
      if (!t || !navState.nav) return;
      const nav = navState.nav, id = t.dataset.id;
      switch (t.dataset.act) {
        case 'project': navState.project = id; go(2); break;
        case 'group': if (id !== navState.group || nav.chat) nav.openGroup(id); break;
        case 'lane': lastArgs?.onSelectSession?.(id); break;
        case 'chat': if (id !== nav.chat) nav.openChat(id); break;
        case 'new-group': nav.newGroup(navState.project); break;
        case 'new-chat': nav.newChat(navState.project); break;
        case 'project-menu': event.stopPropagation(); window.__projectMenu?.open(id, t); break;
        case 'group-delete': window.__group?.deleteGroup(id); break;
      }
    });
    el.addEventListener('toggle', (event) => { if (event.target.matches?.('.adn-records-fold')) navState.recordsOpen = event.target.open; }, true);
    el.addEventListener('keydown', (event) => {
      if (['Enter', ' '].includes(event.key) && event.target.matches('div[data-act]')) { event.preventDefault(); event.target.click(); return; }
      // Esc goes back a level, unless it is closing an open menu (project ··· or a chat's right-click menu).
      const menuOpen = [...document.querySelectorAll('.ctx-menu')].some((menu) => !menu.hidden);
      if (event.key === 'Escape' && navState.level === 2 && !menuOpen && !event.target.closest('input')) { event.preventDefault(); go(1); }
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
      const more = window.__projectMenu?.has(p.id) ? `<button type="button" class="adn-more" data-act="project-menu" data-id="${esc(p.id)}" title="更多操作" aria-label="${esc(p.name)}：更多操作" aria-haspopup="menu">···</button>` : '';
      return `<div class="adn-wrap" role="listitem"><button type="button" class="adn-row adn-project${p.id === nav.project ? ' adn-current' : ''}" data-act="project" data-id="${esc(p.id)}" data-project-row="${esc(p.id)}" title="${esc(p.name)}">
        <span class="adn-ico">${NAV_ICON.folder}</span>
        <span class="adn-main"><span class="adn-name">${esc(p.name)}${p.running ? '<i class="adn-live" title="有任务在跑"></i>' : ''}</span>
        <span class="adn-sub">群聊任务 ${tasks} · 单聊 ${p.chats.length}</span></span>
        ${unread ? `<span class="adn-unread" aria-label="${unread} 条未读">${unread}</span>` : ''}<span class="adn-chev">${NAV_ICON.chev}</span></button>${more}</div>`;
    }).join('');
    el.querySelector('.adn-l1 .adn-list').innerHTML = rowIndex(rows) || '<p class="adn-empty">没有匹配的项目</p>';
  }

  function drawL2() {
    const el = navElement(), nav = navState.nav;
    if (!nav) return;
    if (el.querySelector('.adn-l2 .rename-input')) return;   // a chat is being renamed: redraw after it is done
    const p = nav.projects.find((item) => item.id === navState.project) || nav.projects.find((item) => item.id === nav.project);
    if (!p) return;
    el.querySelector('.adn-title').innerHTML = `<span class="adn-ico">${NAV_ICON.folder}</span><span class="adn-name" title="${esc(p.name)}">${esc(p.name)}</span>` +
      (window.__projectMenu?.has(p.id) ? `<button type="button" class="adn-more" data-act="project-menu" data-id="${esc(p.id)}" title="更多操作" aria-label="${esc(p.name)}：更多操作" aria-haspopup="menu">···</button>` : '');
    const lanes = (lane) => `<div class="adn-lanes" role="list" aria-label="任务线">${lane.map((item) => `
      <button type="button" class="adn-row adn-lane${item.selected ? ' adn-on' : ''}" role="listitem" data-act="lane" data-id="${esc(item.id)}" title="${esc(item.title)}" aria-pressed="${Boolean(item.selected)}">
        <span class="adn-lane-color" style="background:${esc(item.color || 'currentColor')}"></span>${portrait(item.actor, 18)}<span class="adn-text">${esc(item.title)}</span>
        <span class="adn-state adn-state-${item.status}">${STATUS[item.status] || ''}</span></button>`).join('') || '<p class="adn-empty">还没有任务</p>'}</div>`;
    // Under each group chat, the lead's dispatches: one row per member conversation (read-only), opened in the middle.
    // Folded under one row and only for the open group: they are the lead's read-only records, not chats of their own.
    const records = (g) => (g.dispatched || []).length && g.id === nav.group ? `<details class="adn-records-fold"${navState.recordsOpen ? ' open' : ''}><summary class="adn-row adn-record-sum">派遣记录（${g.dispatched.length}）</summary><div class="adn-records" role="list" aria-label="${esc(g.name)} 的派遣记录">${g.dispatched.map((r) => `
      <div class="adn-row adn-record${r.id === nav.chat ? ' adn-on' : ''}${r.status === 'running' ? ' adn-running' : ''}" style="--run: var(--member-${r.provider === 'claude' ? 'lead' : esc(r.provider || 'codex')}, #70a7f7)" role="button" tabindex="0" data-act="chat" data-id="${esc(r.id)}" title="${esc(r.title)}（只读记录）" aria-current="${r.id === nav.chat ? 'true' : 'false'}">
        ${portrait(r.provider, 18)}<span class="adn-dot status-${esc(r.status || 'idle')}"></span><span class="adn-text">${esc(r.title)}</span><span class="adn-badge">派遣</span><span class="adn-time">${esc(r.time || '')}</span></div>`).join('')}</div></details>` : '';
    const groups = p.groups.map((g) => {
      const open = g.id === nav.group;
      return `<div class="adn-wrap"><button type="button" class="adn-row adn-group${open ? ' adn-on' : ''}" data-act="group" data-id="${esc(g.id)}" aria-current="${open ? 'true' : 'false'}" title="${esc(g.name)}">
        <span class="adn-hash">#</span><span class="adn-text">${esc(g.name)}</span>${g.running ? '<i class="adn-live" title="有任务在跑"></i>' : ''}${g.unread ? `<span class="adn-unread">${g.unread}</span>` : ''}</button><button type="button" class="adn-more adn-delete" data-act="group-delete" data-id="${esc(g.id)}" title="删除「${esc(g.name)}」" aria-label="删除群聊 ${esc(g.name)}">×</button></div>${open ? lanes(navState.lanes) : ''}${records(g)}`;
    }).join('');
    const chats = p.chats.map((c) => `
      <div class="adn-row adn-chat${c.id === nav.chat ? ' adn-on' : ''}" role="button" tabindex="0" data-act="chat" data-chat-menu data-id="${esc(c.id)}" title="${esc(c.title)}" aria-current="${c.id === nav.chat ? 'true' : 'false'}">
        ${portrait(c.provider, 20)}<span class="adn-dot status-${esc(c.status || 'idle')}"></span><span class="adn-text s-title">${esc(c.title)}</span>${c.cli ? '<span class="adn-badge">CLI</span>' : ''}<span class="adn-time">${esc(c.time || '')}</span></div>`).join('');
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

  // Elements of the classic window shown inside the surface while it is up; each goes back where it was on hide.
  // Two sets: the sidebar parts (kept for both modes) and a single chat's centre and workspace panel (direct mode only).
  const borrowed = { chrome: new Map(), direct: new Map(), dispatch: new Map() };   // element -> { parent, next }
  function borrow(element, into, set = 'chrome') {
    if (!element || !into || element.parentElement === into) return;
    if (!borrowed[set].has(element)) borrowed[set].set(element, { parent: element.parentElement, next: element.nextSibling });
    into.appendChild(element);
  }
  // keep: an element that stays where it is (and stays recorded as borrowed), so it is not moved home and back on
  // every render — each move resets its scroll (0.9.7: 群聊详情 jumped to the top once a second).
  function giveBack(set, keep) {
    for (const name of set ? [set] : Object.keys(borrowed)) {
      // Reverse order, so an element goes back before the sibling it was placed in front of.
      for (const [element, home] of [...borrowed[name]].reverse()) {
        if (element === keep) continue;
        if (home.parent && element.parentElement !== home.parent) home.parent.insertBefore(element, home.next?.parentElement === home.parent ? home.next : null);
        borrowed[name].delete(element);
      }
    }
  }
  // A single chat inside the surface: the classic centre (breadcrumb, timeline or CLI terminal, its own composer), the
  // right splitter and the workspace panel, side by side as in the classic window, so its layout code keeps working.
  let directBox = null;
  // Group chats: the right column shows the task tree, or the task detail panel (the classic workspace panel with its
  // tabs: tasks with patch review and 应用补丁, lanes, changes, output, members). Remembered on this computer.
  let detailOpen = (() => { try { return localStorage.getItem('agentdesk.lancerDetail') === 'on'; } catch { return false; } })();
  let toolBox = null, header = null;
  function toolElement() {
    if (!toolBox) { toolBox = document.createElement('div'); toolBox.className = 'adn-tool'; }
    if (!toolBox.isConnected) document.body.appendChild(toolBox);
    borrow(document.querySelector('#panel'), toolBox, 'direct');
    if (!toolBox.closeHooked) {
      toolBox.closeHooked = true;
      toolBox.addEventListener('click', (event) => { if (event.target.closest('#closePanel')) { event.stopPropagation(); showDetail(null); } }, true);
    }
    return toolBox;
  }
  function headerElement() {
    if (header) return header;
    header = document.createElement('div');
    header.className = 'agentdesk-lancer-actions';
    header.innerHTML = '<button type="button" class="adn-detail-toggle"></button>';
    header.querySelector('button').addEventListener('click', () => showDetail(detailOpen ? null : 'tasks'));
    return header;
  }
  // panel: a classic panel tab ('tasks', 'diff', 'lanes', …) to open the detail on; null goes back to the task tree.
  function showDetail(panel) {
    detailOpen = Boolean(panel);
    try { localStorage.setItem('agentdesk.lancerDetail', detailOpen ? 'on' : 'off'); } catch {}
    const desk = window.__desk;
    if (detailOpen && desk) {
      desk.state.panelOpen = true;
      desk.applyLayout?.();
      if (typeof panel === 'string') desk.showPanel?.(panel);
    }
    if (lastArgs) show(lastArgs);
  }
  function directElement() {
    if (!directBox) { directBox = document.createElement('div'); directBox.className = 'adn-direct'; }
    // Until React places the box in its slot (on its next commit) it waits in the page, so the classic code that runs
    // in the same turn still finds the chat's elements (document.querySelector misses detached nodes).
    if (!directBox.isConnected) document.body.appendChild(directBox);
    for (const selector of ['.workbench > main.center, .adn-direct > main.center', '#rightSplit', '#panel']) borrow(document.querySelector(selector), directBox, 'direct');
    return directBox;
  }
  let dispatchBox = null;
  function dispatchComposer() {
    if (!dispatchBox) {
      dispatchBox = document.createElement('div');
      dispatchBox.className = 'adn-dispatch-composer';
    }
    if (!dispatchBox.isConnected) document.body.appendChild(dispatchBox);
    for (const selector of ['#threadBanner', '.composer[data-direct]']) borrow(document.querySelector(selector), dispatchBox, 'dispatch');
    return dispatchBox;
  }

  function borrowChrome() {
    const el = navElement();
    borrow(document.getElementById('newGroupProject'), el.querySelector('.adn-head-actions'));
    const foot = el.nextElementSibling;
    borrow(document.getElementById('sideQuota'), foot);
    borrow(document.querySelector('#navParts .side-footer'), foot);
  }

  // Called on every group render. Opening a group (or switching to another one) lands on that group's project.
  function navFor(nav, data) {
    navState.nav = nav;
    const key = nav.group || (nav.chat ? 'chat:' + nav.chat : '');
    navState.lanes = (data.sidebar.find((item) => item.id === 'tasks')?.sessions || []).map((session) => ({
      ...session, color: data.lanes.find((lane) => lane.id === session.id)?.color }));
    const el = navElement();
    if (key !== navState.group) {
      const first = !navState.group;
      navState.group = key;
      navState.project = nav.project;
      if (!key) go(1, { animate: !first });
      else if (first || navState.level !== 2) go(2, { animate: !first && navState.level === 1 });
      else drawL2();
      drawL1();
      return navBox;
    }
    drawL1();
    if (navState.level === 2) drawL2();
    return navBox;
  }

  function show(args) {
    lastArgs = args;
    makePortraits();
    window.AgentDeskSidebarTitle = args.projectName || 'AgentDesk';
    document.documentElement.classList.toggle('dark', document.documentElement.dataset.theme === 'dark');
    themedPortraits();
    if (!window.LancerProcess) { hide(); return; }
    if (!host) {
      host = document.createElement('div');
      host.id = 'lancerShell';
      host.className = 'enable-transparency';
      document.body.appendChild(host);
    }
    if (css()) css().disabled = false;
    document.body.classList.add('lancer-mode');
    host.hidden = false;
    const direct = Boolean(args.direct);
    const dispatch = args.dispatch;
    host.classList.toggle('adn-direct-mode', direct);
    host.classList.toggle('adn-dispatch-mode', Boolean(dispatch));
    const form = composer();
    if (form && !composerHome) composerHome = { parent: form.parentElement, next: form.nextSibling };
    // Switching modes: the group composer goes home in a single chat, and the chat's centre goes home in a group.
    if (direct || dispatch) returnComposer();
    if (!dispatch) {
      giveBack('dispatch');
      dispatchBox?.remove();
    }
    const tools = !direct && !dispatch && detailOpen;
    // The detail panel stays in the tool box while it is shown; only a single chat or a closed detail takes it home.
    if (!direct) giveBack('direct', tools ? document.querySelector('#panel') : null);
    host.classList.toggle('adn-detail-mode', tools);
    const toggle = headerElement().querySelector('button');
    toggle.textContent = tools ? '任务树' : '任务详情';
    toggle.title = tools ? '右侧换回任务树' : '右侧显示任务详情：补丁审核与应用、改动、步骤输出、成员';
    toggle.hidden = direct || Boolean(dispatch);
    const data = toFixture(args);
    // Lanes are members now: default to the lead lane so user & assistant messages render inline (user can still pick 全部会话).
    const lane = dispatch ? 'ai:' + dispatch.provider
      : laneChoice === 'all' ? 'all' : (data.lanes.some((item) => item.id === laneChoice) ? laneChoice : (data.lanes[0]?.id || 'all'));
    shown = { data, lane, direct, dispatch };
    window.LancerProcess.render(host, {
      data, lane, time: data.timelineEnd + 1, composer: direct ? emptyComposer() : dispatch ? dispatchComposer() : form,
      ...(direct ? { conversation: directElement() } : {}),
      ...(tools ? { toolPanel: toolElement() } : {}),
      headerActions: headerElement(),
      ...(args.nav ? { sidebar: navFor(args.nav, data) } : {}),
      onSelectSession: (id) => args.onSelectSession?.(id),
      onSelectLane: (id) => {
        if (dispatch && id !== lane) { laneChoice = id; args.nav.openGroup(args.nav.group); return; }
        // Drawn at once: waiting for the next periodic render made a lane switch (reel click, ← / →) take 1.7–3 s.
        laneChoice = id; args.onSelectLane?.(id); if (lastArgs) show(lastArgs);
      },
      onSelectEvent: (id) => {
        const event = data.events.find((item) => item.id === id);
        if (dispatch && event && !data.dispatchEventIds.has(id)) {
          laneChoice = event.lane;
          args.nav.openGroup(args.nav.group);
          return;
        }
        if (!dispatch && event && laneChoice !== 'all' && laneChoice !== event.lane) { laneChoice = event.lane; show(lastArgs); }
        args.onSelectEvent?.(id);
      },
      onToggle: (id, open) => args.onToggle?.(id, open),
      sessionKey: args.sessionKey || 'agentdesk',
    });
    // React renders on its own schedule; the composer goes into its slot once the slot exists (again after a
    // single chat, when the slot itself did not change).
    requestAnimationFrame(() => {
      const slot = host.querySelector('.agentdesk-composer-slot');
      if (lastArgs === args && !direct && !dispatch && form && slot && form.parentElement !== slot) slot.appendChild(form);
      if (args.nav && navEl?.isConnected) borrowChrome();
    });
  }

  function hide() {
    if (!host || host.hidden) return;
    host.hidden = true;
    document.documentElement.classList.remove('dark');
    document.body.classList.remove('lancer-mode');
    if (css()) css().disabled = true;
    const form = composer();
    giveBack('dispatch');
    dispatchBox?.remove();
    giveBack('direct');
    returnComposer();
    giveBack();
  }
  function returnComposer() {
    const form = composer();
    if (form && composerHome?.parent && form.parentElement !== composerHome.parent) composerHome.parent.insertBefore(form, composerHome.next?.parentElement === composerHome.parent ? composerHome.next : null);
  }
  // Lancer draws its own demo composer when given none; a single chat has its composer in the borrowed centre.
  let blank = null;
  const emptyComposer = () => blank || (blank = document.createElement('div'));
  // A single chat: no task lines, the chat's own centre in the middle, the same menu on the left.
  function showDirect(args) {
    show({ ...args, direct: true, tasks: [], chats: [], selected: null, groupModel: () => null, describe: (code) => code, sessionKey: 'chat:' + (args.nav?.chat || '') });
  }


  // A theme switch repaints the surface: Lancer's dark class, and the avatars that have a dark-theme copy.
  new MutationObserver(() => { if (host && !host.hidden && lastArgs) show(lastArgs); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  // Ctrl+K: the search box of the first level.
  function focusSearch() {
    if (navState.level !== 1) go(1);
    navElement().querySelector('.adn-search input')?.focus();
  }
  window.AgentDeskLancer = { toFixture, show, showDirect, hide, focusSearch, showDetail };
})();
