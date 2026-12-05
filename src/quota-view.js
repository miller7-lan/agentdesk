// "额度与分工": opened from the quota items in the status bar.
// It shows every member's subscription quota as a double ring (outer: 5-hour window, inner: weekly), the rule
// that quota triggers (above the soft line a member only takes its main jobs, above the hard line nothing), and
// the live hand-out order for each kind of work: who takes it now, and why each member before them is skipped.
(() => {
  const A = window.__desk;
  if (!A) return;
  const { $, esc } = A;
  const avatars = window.AgentDeskAvatars;
  const api = window.desk?.orchestrator;
  // Gemini is not connected for now (0.11.2): it gets no card and no place in the order.
  const ROLES = ['claude', 'codex', 'grok', 'antigravity'];
  const names = { claude: 'Claude', codex: 'Codex', grok: 'Grok Build', antigravity: 'Antigravity', gemini: 'Gemini' };
  const capabilities = [['plan', '规划'], ['triage', '诊断'], ['scout', '侦察'], ['implement', '改代码'], ['review', '审查'], ['research', '查资料'], ['accept', '验收']];
  const capName = Object.fromEntries(capabilities);
  // The person's order for each kind of work (kept on this computer and sent with every group task). Every member
  // has a place in every kind of work; the person only moves them and picks each one's model. An entry is a member
  // ("codex", its default model) or a member on one model ("codex@gpt-5.5"). Nobody outside the order steps in.
  const store = A.store;
  const savedOrder = () => store.get('routeOrder', {});
  const parse = (entry) => { const [role, model] = String(entry).split('@'); return { entry: String(entry), role, model }; };
  const modelLabel = (role, model) => model ? (data?.models?.[role]?.models?.[model]?.label || window.AgentDeskLanes?.modelShort?.(model) || model) : '';
  const members = () => ROLES.filter((role) => data.team.configured.includes(role));
  // The order shown: the person's saved order (one place per member), then the members it does not name yet in the
  // orchestrator's default order, then any configured member the defaults leave out.
  function chainFor(capability) {
    const all = members();
    const seen = new Set();
    const chain = [];
    const put = (item) => { if (all.includes(item.role) && !seen.has(item.role)) { seen.add(item.role); chain.push(item); } };
    (savedOrder()[capability] || []).map(parse).forEach(put);
    (data.team.routes?.[capability] || []).map(parse).forEach(put);
    all.map(parse).forEach(put);
    return chain;
  }
  function save(capability, chain) {
    store.set('routeOrder', { ...savedOrder(), [capability]: chain.map((item) => item.entry) });
    render();
  }
  function move(capability, entry, step) {
    const chain = chainFor(capability);
    const from = chain.findIndex((item) => item.entry === entry);
    const to = from + step;
    if (from < 0 || to < 0 || to >= chain.length) return;
    [chain[from], chain[to]] = [chain[to], chain[from]];
    save(capability, chain);
  }
  function setModel(capability, role, model) {
    save(capability, chainFor(capability).map((item) => item.role === role ? parse(model ? role + '@' + model : role) : item));
  }
  const version = (id) => (/(\d+(?:[.-]\d+)*)/.exec(id)?.[1] || '').split(/[.-]/).map(Number).filter((n) => n <= 999);
  const newest = (a, b) => { const x = version(a), y = version(b); for (let i = 0; i < Math.max(x.length, y.length); i += 1) { const d = (y[i] ?? -1) - (x[i] ?? -1); if (d) return d; } return 0; };
  function modelPicker(capability, role, model) {
    const ids = Object.keys(data.models?.[role]?.models || {}).sort(newest);
    if (!ids.length) return '';
    const options = [['', '默认模型'], ...ids.map((id) => [id, modelLabel(role, id)])]
      .map(([value, text]) => `<option value="${esc(value)}"${value === (model || '') ? ' selected' : ''}>${esc(text)}</option>`).join('');
    return `<select class="qv-pick-model" data-qv-model="${capability}" data-role="${role}" aria-label="${capName[capability]}：${names[role]} 用哪个模型" title="${names[role]} 做${capName[capability]}用的模型">${options}</select>`;
  }
  const levels = {
    ok: ['正常', 'ok'], reserved: ['只接主业', 'reserved'], stopped: ['已停', 'stopped'],
    auth: ['需登录', 'auth'], offline: ['离线', 'auth'], cooling: ['冷却中', 'stopped'], absent: ['未配置', 'auth'], unknown: ['未读到', 'auth'],
  };


  let data = null;
  let error = '';
  let loading = false;
  let loadedAt = 0;
  let focus = null;

  async function control(operation) {
    const result = await api.control({ operation });
    if (!result?.ok) throw Error(result?.error || 'unavailable');
    return result.value;
  }

  // A click on 「刷新」 while a reading is under way (the minute refresh, or a slow quota reading) is not dropped:
  // one more reading follows the current one, and the button says it is refreshing.
  let again = false;
  async function load() {
    if (loading) { again = true; updateTime(); return; }
    loading = true;
    if (!data) render(); else updateTime();
    try {
      if (!api) throw Error('offline');
      const [quotas, routes, resources] = await Promise.all([
        control('quota_status').catch((e) => ({ failed: e.message })),
        control('routes'),
        control('resource_status').catch(() => null),
      ]);
      if (!routes?.team) throw Error(routes?.ssh || routes?.relay ? 'old_orchestrator' : 'offline');
      data = { quotas: Array.isArray(quotas) ? quotas : [], quotaError: quotas?.failed, team: routes.team, resources, live: true,
        models: routes.modelProfiles || {}, writeProviders: routes.writeProviders || [] };
      error = '';
    } catch (e) {
      // Offline: say so, with no example or old numbers that could be mistaken for live ones.
      data = { offline: true };
      error = e.message === 'old_orchestrator' ? '主控版本较旧，请更新 VPS2 后查看实时数据。' : '';
    } finally {
      loading = false;
      loadedAt = Date.now();
      try { window.dispatchEvent(new CustomEvent('agentdesk:quota')); } catch {}
      render();
      renderMini();
      if (again) { again = false; setTimeout(load, 0); }
    }
  }

  // Codex's own account usage from the direct connection, when the orchestrator does not report Codex.
  function codexFromLive() {
    const usage = window.__live?.usage?.();
    const snap = usage?.rateLimits || usage;
    if (!snap?.primary && !snap?.secondary) return null;
    const win = (w) => w ? { usedPercent: w.usedPercent, resetsAt: w.resetsAt > 1e12 ? Math.round(w.resetsAt / 1000) : w.resetsAt } : null;
    return { provider: 'codex', buckets: [{ fiveHour: win(snap.primary), weekly: win(snap.secondary) }], source: 'direct' };
  }

  const windowOf = (entry, key) => (entry?.buckets || []).map((bucket) => bucket[key]).filter(Boolean)
    .sort((a, b) => (b.usedPercent ?? 0) - (a.usedPercent ?? 0))[0] || null;
  function resetText(window) {
    if (!window?.resetsAt) return '';
    const ms = window.resetsAt * 1000 - Date.now();
    if (ms <= 0) return '即将重置';
    const h = Math.floor(ms / 3600000);
    const m = Math.floor(ms / 60000) % 60;
    return h >= 24 ? new Date(window.resetsAt * 1000).toLocaleDateString(undefined, { weekday: 'short' }) + '重置' : `${h}:${String(m).padStart(2, '0')} 后重置`;
  }

  // The same decision routing.js makes, for display: can this member take this kind of work now, and if not, why.
  // Above the soft line a member only takes the work it is first in (its main job); above the hard line nothing.
  function standing(role, capability, primary) {
    const team = data.team;
    if (!team.configured.includes(role)) return 'absent';
    if (team.authRequired?.includes(role)) return 'auth';
    const block = team.blocked?.[role];
    if (block) return block.reason === 'auth' ? 'auth' : 'cooling';
    const quota = data.quotas.find((entry) => entry.provider === role);
    const used = quota?.used ?? team.quotaUsed?.[role];
    const policy = team.quotaPolicy?.[role];
    if (!Number.isFinite(used) || !policy || used < policy.soft) return 'ok';
    if (used >= policy.hard) return 'stopped';
    return capability && role === primary ? 'reserved' : 'reserved-other';
  }
  const takes = (state) => state === 'ok' || state === 'reserved';

  function ring(five, week, color) {
    const arc = (r, pct, w, alpha) => {
      const len = 2 * Math.PI * r;
      return `<circle cx="41" cy="41" r="${r}" fill="none" stroke="var(--qv-track)" stroke-width="${w}"/>` + (Number.isFinite(pct)
        ? `<circle cx="41" cy="41" r="${r}" fill="none" stroke="${color}" stroke-opacity="${alpha}" stroke-width="${w}" stroke-linecap="round" stroke-dasharray="${len * Math.min(100, pct) / 100} ${len}"/>` : '');
    };
    const top = Math.max(five ?? -1, week ?? -1);
    return `<div class="qv-ring"><svg viewBox="0 0 82 82">${arc(35, five, 7, 1)}${arc(24, week, 6, .55)}</svg>
      <div class="qv-big">${top >= 0 ? `<b>${Math.round(top)}%</b><small>${(five ?? -1) >= (week ?? -1) ? '5 小时' : '每周'}</small>` : '<small>未读到</small>'}</div></div>`;
  }

  function card(role) {
    const team = data.team;
    const found = data.quotas.find((item) => item.provider === role) || (role === 'codex' ? codexFromLive() : null);
    // A snapshot (the last turn's report) is not live: show 离线 rather than its old numbers.
    const stale = found?.source === 'snapshot' || found?.usedSource === 'snapshot';
    const entry = stale ? null : found;
    const five = windowOf(entry, 'fiveHour');
    const week = windowOf(entry, 'weekly');
    const policy = team.quotaPolicy?.[role] || entry?.policy;
    const used = entry?.used ?? Math.max(five?.usedPercent ?? -1, week?.usedPercent ?? -1);
    const state = stale ? 'offline' : !team.configured.includes(role) ? 'absent' : team.authRequired?.includes(role) || team.blocked?.[role]?.reason === 'auth' ? 'auth'
      : team.blocked?.[role] ? 'cooling' : entry?.level && entry.level !== 'unknown' ? entry.level : used >= 0 ? 'ok' : 'unknown';
    const [label, tone] = levels[state];
    const color = `var(--qv-${tone})`;
    const main = capabilities.filter(([key]) => team.configured.includes(role) && chainFor(key)[0]?.role === role).map(([, label]) => label).join('、');
    const rule = !policy ? '' : policy.soft >= policy.hard ? `${policy.hard}% 前什么都接，到了就停`
      : `超过 ${policy.soft}% 只接${main ? '排第一的活（' + main + '）' : '排第一的活（现在没有）'}；${policy.hard}% 停止派活`;
    const block = team.blocked?.[role];
    const note = block ? (block.reason === 'auth' ? '登录失效，' : '额度报尽，') + new Date(block.until).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) + ' 后再试'
      : team.authRequired?.includes(role) ? '在 VPS2 完成登录后才会派活' : entry?.source === 'direct' ? '来自 Codex 直连账户'
      : stale ? '实时额度读不到，显示离线（不再用最近一轮对话报告的旧用量）'
      : entry?.source === 'estimate' ? '估算：按主控调用次数，' + [five && `5 小时 ${five.calls}/${five.limit} 次`, week && `每周 ${week.calls}/${week.limit} 次`].filter(Boolean).join('，')
      : entry?.reason === 'no_quota_source' ? '这个 CLI 不报告额度；在配置里填 callLimits 即可按调用次数估算' : '';
    return `<article class="qv-card ${focus === role ? 'focused' : ''}" data-tone="${tone}">
      <header>${avatars?.html(role === 'claude' ? 'lead' : role, { size: 22, still: true }) || ''}<b>${names[role]}</b>${entry?.source === 'estimate' ? '<span class="qv-est">估算</span>' : ''}<span class="qv-level">${label}</span></header>
      <div class="qv-body">${ring(five?.usedPercent, week?.usedPercent, color)}<div class="qv-stats">
        <div class="qv-row"><i style="background:${color}"></i>5 小时<b>${Number.isFinite(five?.usedPercent) ? Math.round(five.usedPercent) + '%' : '—'}</b></div>
        <div class="qv-reset">${esc(resetText(five))}</div>
        <div class="qv-row"><i style="background:${color};opacity:.55"></i>每周<b>${Number.isFinite(week?.usedPercent) ? Math.round(week.usedPercent) + '%' : '—'}</b></div>
        <div class="qv-reset">${esc(resetText(week))}</div>
      </div></div>
      ${policy ? `<div class="qv-line" title="软线 ${policy.soft}% · 硬线 ${policy.hard}%"><span class="fill" style="width:${Math.max(0, Math.min(100, used))}%;background:${color}"></span>
        <span class="mark" style="left:${policy.soft}%"></span><span class="mark" style="left:${policy.hard}%"></span></div>` : ''}
      <p class="qv-rule">${esc(rule)}</p>${note ? `<p class="qv-note">${esc(note)}</p>` : ''}
    </article>`;
  }

  function routesTable() {
    return capabilities.map(([key, label]) => {
      let picked = false;
      const list = chainFor(key);
      const primary = list[0]?.role;
      const chain = list.map((item, index) => {
        const { role, model, entry } = item;
        const state = standing(role, key, primary);
        const takesIt = !picked && takes(state);
        if (takesIt) picked = true;
        const why = takesIt ? (state === 'reserved' ? '接手（主业）' : '接手')
          : picked ? '后备' : { absent: '未配置', auth: '需登录', cooling: '冷却中', stopped: '已停', 'reserved-other': '只接主业' }[state] || '跳过';
        const arrows = `<span class="qv-move"><button type="button" data-qv-move="${key}" data-entry="${esc(entry)}" data-step="-1" ${index ? '' : 'disabled'} title="往前排" aria-label="${names[role]} 往前排">‹</button><button type="button" data-qv-move="${key}" data-entry="${esc(entry)}" data-step="1" ${index < list.length - 1 ? '' : 'disabled'} title="往后排" aria-label="${names[role]} 往后排">›</button></span>`;
        return `${index ? '<span class="qv-arrow">›</span>' : ''}<span class="qv-member ${takesIt ? 'pick' : picked ? 'backup' : 'skip'}">
          ${avatars?.html(role === 'claude' ? 'lead' : role, { size: 18, still: true }) || ''}<span class="qv-name">${names[role]}</span>${modelPicker(key, role, model)}${why === '后备' ? '' : `<small>${why}</small>`}${arrows}</span>`;
      }).join('');
      return `<div class="qv-route"><span class="qv-cap">${label}</span><div class="qv-chain">${chain}${picked ? '' : '<span class="qv-wait">都接不了，这一步先停下等待</span>'}</div></div>`;
    }).join('');
  }

  function resourceCard() {
    const host = data.resources?.host;
    const r = host ? { memory: { used: host.memoryUsedBytes, total: host.memoryTotalBytes },
      swap: { used: host.swapUsedBytes, total: host.swapTotalBytes } } : data.resources;
    if (!r) return '';
    const gb = (bytes) => (bytes / 1024 ** 3).toFixed(1);
    const rows = [
      r.memory && ['内存', r.memory.used / r.memory.total, `${gb(r.memory.used)} / ${gb(r.memory.total)} GB`],
      r.swap?.total && ['交换', r.swap.used / r.swap.total, `${gb(r.swap.used)} / ${gb(r.swap.total)} GB`],
      r.disk?.total && ['磁盘', r.disk.used / r.disk.total, `剩 ${Math.round(100 - r.disk.used / r.disk.total * 100)}%`],
    ].filter(Boolean);
    if (!rows.length) return '';
    return `<article class="qv-card qv-res"><header><b>VPS2 资源</b></header>${rows.map(([k, v, t]) =>
      `<div class="qv-resrow">${k}<span class="qv-bar"><i style="width:${Math.round(v * 100)}%"></i></span><b>${t}</b></div>`).join('')}</article>`;
  }

  function render() {
    const dialog = $('#quotaDialog');
    if (!dialog?.open) return;
    const body = dialog.querySelector('.qv-content');
    if (!data) { body.innerHTML = '<p class="qv-empty">正在读取…</p>'; return; }
    if (data.offline) {
      body.innerHTML = `<p class="qv-empty qv-offline"><b>离线</b><br>${esc(error || '主控未连接，读不到额度和分工。连上后点刷新或重新打开这里。')}</p>`;
      updateTime();
      return;
    }
    const roles = ROLES.filter((role) => data.team.configured.includes(role) || data.quotas.some((q) => q.provider === role) || (role === 'codex' && codexFromLive()));
    body.innerHTML = `${error ? `<p class="qv-banner">${esc(error)}</p>` : ''}
      ${data.quotaError ? '<p class="qv-banner">主控没有开放额度读取（quotaBridges），只能显示分工规则。</p>' : ''}
      <section class="qv-cards">${roles.map(card).join('')}${resourceCard()}</section>
      <section class="qv-section"><h3>分工与降级顺序 <small>实时 · 每种活从左往右找第一个能接的成员 · 用 ‹ › 调顺序，下拉选模型</small></h3>${routesTable()}</section>
      <section class="qv-section qv-rules"><h3>规则</h3><ul>
        <li>每种活四个 AI 都有位置，顺序和模型由你定；保存在这台电脑上，随你发出的群聊任务一起发给主控，不影响别人发的任务。</li>
        <li>从左往右找第一个能接的；排第一的是它的主业。组长（规划、诊断、验收）可以是任何 AI，审查也可以交给写代码的同一个 AI。</li>
        <li>额度按 5 小时和每周窗口里<b>用得多的那个</b>算：过了软线只接自己排第一的活，过了硬线不再派活。软线、硬线由系统设。</li>
        <li>一种活里四个都接不了（额度、登录）时，这一步先停下等待，不会找名单外的人。</li>
        <li>CLI 报额度用尽会冷却 30 分钟，报登录失效会停 6 小时，到时自动恢复。卡住时先换同一个 AI 的其他模型。</li>
      </ul></section>`;
    updateTime();
  }

  // 「放大 / 还原」: the dialog fills the window; the choice is kept on this computer.
  function zoom(dialog) {
    const on = Boolean(store.get('quotaZoom', false));
    dialog.classList.toggle('qv-max', on);
    const button = dialog.querySelector('[data-qv-zoom]');
    if (button) { button.textContent = on ? '还原' : '放大'; button.setAttribute('aria-pressed', String(on)); }
  }
  function ensureDialog() {
    let dialog = $('#quotaDialog');
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.id = 'quotaDialog';
    dialog.className = 'quota-dialog';
    dialog.setAttribute('aria-labelledby', 'quotaDialogTitle');
    dialog.innerHTML = `<header class="qv-head"><h2 id="quotaDialogTitle">额度与分工</h2><span class="qv-time"></span>
      <button type="button" class="btn" data-qv-refresh>刷新</button><button type="button" class="btn qv-zoom" data-qv-zoom aria-pressed="false">放大</button><button type="button" class="qv-close" data-qv-close aria-label="关闭">×</button></header>
      <div class="qv-content"></div>`;
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog || event.target.closest('[data-qv-close]')) dialog.close();
      else if (event.target.closest('[data-qv-refresh]')) load();
      else if (event.target.closest('[data-qv-zoom]')) { store.set('quotaZoom', !store.get('quotaZoom', false)); zoom(dialog); }
      else if (event.target.closest('[data-qv-move]')) {
        const button = event.target.closest('[data-qv-move]');
        move(button.dataset.qvMove, button.dataset.entry, Number(button.dataset.step));
      }
    });
    dialog.addEventListener('change', (event) => {
      const select = event.target.closest('[data-qv-model]');
      if (select) setModel(select.dataset.qvModel, select.dataset.role, select.value);
    });
    document.body.appendChild(dialog);
    zoom(dialog);
    return dialog;
  }

  // Live while the page is open and the window is in view: a new reading every 10 seconds, and the reset
  // countdowns tick every second in between.
  // Quotas are read the way each CLI's /usage reads them (orchestrator/quotas.js), once a minute; 「刷新」 reads now.
  const LIVE_MS = 60_000;
  let ticker = null;
  function updateTime() {
    const button = $('#quotaDialog [data-qv-refresh]');
    if (button) { button.textContent = loading ? '刷新中…' : '刷新'; button.classList.toggle('qv-refreshing', loading); }
    const label = $('#quotaDialog .qv-time');
    if (!label) return;
    const age = loadedAt ? Math.round((Date.now() - loadedAt) / 1000) : 0;
    label.textContent = loading && !data ? '读取中…'
      : loadedAt ? (data?.live ? '实时 · ' : '') + (age < 2 ? '刚刚更新' : age + ' 秒前更新') + ' · 每 1 分钟刷新' : '';
  }
  function tick() {
    const dialog = $('#quotaDialog');
    if (!dialog?.open) { clearInterval(ticker); ticker = null; return; }
    if (document.hidden) return;
    // a model dropdown in use is not pulled away by a refresh; the next tick catches up
    const busy = dialog.contains(document.activeElement) && document.activeElement.tagName === 'SELECT';
    if (!loading && !busy && Date.now() - loadedAt >= LIVE_MS) load();
    else updateTime();
  }
  function open(member) {
    focus = member || null;
    const dialog = ensureDialog();
    if (!dialog.open) dialog.showModal();
    render();
    if (!data || Date.now() - loadedAt > LIVE_MS) load();
    ticker ||= setInterval(tick, 1000);
  }

  // Every quota item in the status bar opens this page.
  document.querySelector('.statusbar')?.addEventListener('click', (event) => {
    const item = event.target.closest('#sbUsage, .sb-quota, #sbQuotaOpen');
    if (!item) return;
    event.stopPropagation();
    open(item.dataset.statusMember || (item.id === 'sbUsage' ? 'codex' : null));
  }, true);

  // ---- Sidebar meters: one short bar per member at the bottom of the project list; details on hover ----
  function usedOf(role) {
    const found = data?.quotas?.find((item) => item.provider === role) || (role === 'codex' ? codexFromLive() : null);
    if (!found || found.source === 'snapshot' || found.usedSource === 'snapshot') return null;
    const five = windowOf(found, 'fiveHour'), week = windowOf(found, 'weekly');
    const used = found.used ?? Math.max(five?.usedPercent ?? -1, week?.usedPercent ?? -1);
    return used >= 0 ? Math.min(100, used) : null;
  }
  function renderMini() {
    const box = $('#sideQuota');
    if (!box) return;
    if (!data || data.offline) { box.innerHTML = '<span class="sq-off" data-hover="quota-offline">额度 · 离线</span>'; return; }
    const roles = ROLES.filter((role) => data.team.configured.includes(role) || data.quotas.some((q) => q.provider === role));
    box.innerHTML = roles.map((role) => {
      const used = usedOf(role);
      const tone = used === null ? 'unknown' : used >= 90 ? 'bad' : used >= 70 ? 'warn' : 'ok';
      return `<button type="button" class="sq" data-hover="quota" data-hover-side="right" data-quota-role="${role}" data-tone="${tone}" aria-label="${names[role]} 额度">
        <span class="sq-name">${names[role]}</span><span class="sq-bar"><i style="width:${used ?? 0}%"></i></span><span class="sq-pct">${used === null ? '—' : Math.round(used) + '%'}</span></button>`;
    }).join('');
  }
  $('#sideQuota')?.addEventListener('click', (event) => { const item = event.target.closest('[data-quota-role]'); if (item) open(item.dataset.quotaRole); });
  // Refresh in the background once a minute while the window is visible.
  setTimeout(() => { load(); setInterval(() => { if (!document.hidden && !loading) load(); }, LIVE_MS); }, 1500);
  window.AgentDeskHover?.register('quota', (element) => data && !data.offline ? `<div class="hc-quota">${card(element.dataset.quotaRole)}</div><p class="hc-hint">点击打开额度与分工</p>` : '');
  window.AgentDeskHover?.register('quota-offline', () => '<b>额度读不到</b><p>主控还没连上。连上后这里每分钟自动刷新。</p>');

  window.__quotaView = { open, used: (role) => usedOf(role), card: (role) => data && !data.offline ? card(role) : '', snapshot: () => data, async latest() { if (!data || Date.now() - loadedAt > LIVE_MS) await load(); return data; } };
})();
