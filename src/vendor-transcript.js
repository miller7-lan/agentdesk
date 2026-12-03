// A member's work in its dispatch conversation, drawn the way that CLI's own interface draws it (2026-12-03 09.17:
// 「以官方为准」, 「各用各家官方样式」): Claude Code's ● / ⎿ lines and grouped reads, Codex's • Ran / • Edited /
// • Explored with └, Grok Build's tool labels with sources and retries, Antigravity's task list with timed steps.
// Input is a step's activity record (orchestrator/activity.js): items with kind, the vendor's own tool name, output,
// status, and per-turn totals. Output is HTML for one chat bubble; everything from the record is escaped.
(function (root) {
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const short = (value, limit) => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); return text.length > limit ? text.slice(0, limit - 1) + '…' : text; };
  const lines = (text) => String(text ?? '').replace(/\s+$/, '').split('\n');
  const failedOf = (item) => item.status === 'failed' || (Number.isFinite(item.exitCode) && item.exitCode !== 0);
  const runningOf = (item) => item.status === 'running' || item.status === 'in_progress';
  const seconds = (ms) => {
    if (!Number.isFinite(ms)) return '';
    if (ms < 1000) return Math.max(0, Math.round(ms)) + 'ms';
    const s = Math.round(ms / 1000);
    return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  };
  const tokens = (n) => !Number.isFinite(n) ? '' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  const base = (path) => String(path || '').split(/[\\/]/).filter(Boolean).pop() || String(path || '');
  // Output under a tool line: the first lines, the rest behind "+N lines" (a <details> that stays as the person left it).
  function outputBlock(text, open, prefix, keep = 3) {
    if (!text || !String(text).trim()) return '';
    const all = lines(text);
    const head = all.slice(0, keep).map(esc).join('\n');
    if (all.length <= keep) return `<pre class="vt-out">${prefix}${head}</pre>`;
    return `<details class="vt-more" data-vt="${esc(open.key)}" ${open.is ? 'open' : ''}><summary><pre class="vt-out">${prefix}${head}\n<span class="vt-dim">… +${all.length - keep} lines</span></pre></summary>` +
      `<pre class="vt-out vt-full">${esc(all.slice(keep).join('\n'))}</pre></details>`;
  }
  const spin = '<span class="vt-spin" aria-hidden="true"></span>';
  const planList = (steps, marks) => (steps || []).map((step) =>
    `<div class="vt-todo${step.done ? ' done' : step.active ? ' active' : ''}">${step.done ? marks[0] : step.active ? marks[1] : marks[2]} ${esc(step.text)}</div>`).join('');

  // ── Claude Code ─────────────────────────────────────────────────────────────────────────────────────────────
  const CLAUDE_READS = /^(Read|Grep|Glob|LS|NotebookRead)$/;
  function claude(items, ctx) {
    const out = [];
    let reads = [];
    const flushReads = () => {
      if (!reads.length) return;
      const counts = {};
      for (const item of reads) counts[item.tool] = (counts[item.tool] || 0) + 1;
      const words = Object.entries(counts).map(([tool, n]) => tool === 'Read' ? `Read ${n} file${n > 1 ? 's' : ''}`
        : tool === 'Grep' ? `searched for ${n} pattern${n > 1 ? 's' : ''}` : tool === 'Glob' ? `listed ${n} pattern${n > 1 ? 's' : ''}` : `${tool} ×${n}`);
      const text = words.join(', ');
      out.push(`<details class="vt-row vt-group" data-vt="${esc(ctx.key('g' + out.length))}" ${ctx.open('g' + out.length) ? 'open' : ''}><summary><span class="vt-bullet">●</span>${esc(text[0].toUpperCase() + text.slice(1))} <span class="vt-dim">(ctrl+o to expand)</span></summary>` +
        reads.map((item) => `<div class="vt-sub">${esc(item.tool)}(${esc(short(item.input, 120))})</div>`).join('') + '</details>');
      reads = [];
    };
    items.forEach((item, index) => {
      if (item.kind === 'tool' && CLAUDE_READS.test(item.tool || '') && !failedOf(item)) { reads.push(item); return; }
      flushReads();
      const key = 'i' + index;
      const bullet = (state) => `<span class="vt-bullet ${state}">●</span>`;
      const state = runningOf(item) ? 'run' : failedOf(item) ? 'fail' : 'ok';
      switch (item.kind) {
        case 'session': if (item.model) out.push(`<div class="vt-row vt-dim">model: ${esc(item.model)}</div>`); break;
        case 'thinking': out.push(`<details class="vt-row vt-think" data-vt="${esc(ctx.key(key))}" ${ctx.open(key) ? 'open' : ''}><summary><span class="vt-star">✻</span> <i>Thinking…</i></summary><div class="vt-thought">${esc(item.text)}</div></details>`); break;
        case 'message': out.push(`<div class="vt-row vt-say">${bullet('say')}<div class="vt-md">${ctx.md(item.text)}</div></div>`); break;
        case 'command': out.push(`<div class="vt-row">${bullet(state)}<b>${esc(item.tool || 'Bash')}</b>(${esc(short(item.command, 160))})${item.background ? ' <span class="vt-dim">· background</span>' : ''}${runningOf(item) ? spin : ''}` +
          (item.description ? `<div class="vt-dim vt-indent">${esc(item.description)}</div>` : '') +
          outputBlock(item.output || (runningOf(item) ? 'Running…' : '(No content)'), { key: ctx.key(key), is: ctx.open(key) }, '  ⎿  ') + '</div>'); break;
        case 'edit': {
          const file = item.files?.[0] || {};
          const verb = /^write$/i.test(file.change || '') ? 'Write' : 'Update';
          const counts = Number.isFinite(file.added) ? `Updated <b>${esc(base(file.path))}</b> with ${file.added} addition${file.added === 1 ? '' : 's'} and ${file.removed} removal${file.removed === 1 ? '' : 's'}` : '';
          const diff = file.diff ? `<pre class="vt-diff">${lines(file.diff).map((line) => `<span class="${line[0] === '+' ? 'vt-add' : 'vt-del'}">${esc(line)}</span>`).join('\n')}</pre>` : '';
          out.push(`<div class="vt-row">${bullet(state)}<b>${verb}</b>(${esc(file.path)})${runningOf(item) ? spin : ''}${counts ? `<div class="vt-indent">  ⎿  ${counts}</div>` : ''}${diff}${item.error ? `<div class="vt-err">  ⎿  ${esc(item.error)}</div>` : ''}</div>`);
          break;
        }
        case 'plan': out.push(`<div class="vt-row">${bullet('ok')}<b>Update Todos</b><div class="vt-indent">${planList(item.steps, ['☒', '☐', '☐'])}</div></div>`); break;
        case 'tool': out.push(`<div class="vt-row">${bullet(state)}<b>${esc(item.tool || item.name)}</b>(${esc(short(item.input, 160))})${runningOf(item) ? spin : ''}` +
          outputBlock(item.output, { key: ctx.key(key), is: ctx.open(key) }, '  ⎿  ') + '</div>'); break;
        case 'search': out.push(`<div class="vt-row">${bullet(state)}<b>Web Search</b>("${esc(item.text)}")${runningOf(item) ? spin : ''}</div>`); break;
        case 'background': out.push(`<div class="vt-row vt-dim">${bullet(item.status === 'running' ? 'run' : item.status === 'failed' ? 'fail' : 'ok')}Background ${esc(item.taskType === 'local_agent' ? 'agent' : 'task')}: ${esc(item.text)} · ${esc(item.status)}${item.durationMs ? ' · ' + seconds(item.durationMs) : ''}</div>`); break;
        case 'retry': out.push(`<div class="vt-row vt-warn">  ⎿  API Error${item.reason ? ' (' + esc(item.reason) + ')' : ''} · Retrying${item.delayMs ? ' in ' + (item.delayMs / 1000).toFixed(1) + ' seconds' : ''}… (attempt ${esc(item.attempt)}/${esc(item.max)})</div>`); break;
        case 'compaction': out.push(`<div class="vt-row vt-dim">✻ Conversation compacted · ${esc(item.text)}</div>`); break;
        case 'error': out.push(`<div class="vt-row vt-err">${bullet('fail')}${esc(item.text)}</div>`); break;
        case 'turn': out.push(`<div class="vt-row vt-dim">✻ Cooked for ${seconds(item.durationMs)}${item.usage?.output ? ' · ↓ ' + tokens(item.usage.output) + ' tokens' : ''}${Number.isFinite(item.costUsd) ? ' · $' + item.costUsd.toFixed(2) : ''}</div>`); break;
        default: break;
      }
    });
    flushReads();
    return out;
  }

  // ── Codex CLI ───────────────────────────────────────────────────────────────────────────────────────────────
  const CODEX_EXPLORE = /^(cat|sed|head|tail|ls|rg|grep|find|nl|wc|git (status|log|show|diff)|pwd)\b/;
  function codex(items, ctx) {
    const out = [];
    let explore = [];
    const flush = () => {
      if (!explore.length) return;
      out.push(`<div class="vt-row"><span class="vt-dot">•</span><b>Explored</b>` + explore.map((item, i) =>
        `<div class="vt-indent">${i ? '   ' : '  └ '}${esc(/^(rg|grep)\b/.test(item.command) ? 'Search ' : /^(cat|sed|head|tail|nl)\b/.test(item.command) ? 'Read ' : /^(ls|find)\b/.test(item.command) ? 'List ' : 'Run ')}${esc(short(item.command, 120))}</div>`).join('') + '</div>');
      explore = [];
    };
    items.forEach((item, index) => {
      const key = 'i' + index;
      if (item.kind === 'command' && !runningOf(item) && !failedOf(item) && CODEX_EXPLORE.test(String(item.command).replace(/^(?:bash -lc |\/bin\/\w+ -lc )['"]?/, ''))) { explore.push(item); return; }
      flush();
      switch (item.kind) {
        case 'thinking': out.push(`<div class="vt-row vt-think-codex"><span class="vt-dot dim">•</span><i>${ctx.md(item.text)}</i></div>`); break;
        case 'message': out.push(`<div class="vt-row vt-say"><span class="vt-dot">•</span><div class="vt-md">${ctx.md(item.text)}</div></div>`); break;
        case 'command': out.push(`<div class="vt-row"><span class="vt-dot ${runningOf(item) ? 'run' : failedOf(item) ? 'fail' : 'ok'}">•</span><b>${runningOf(item) ? 'Running' : 'Ran'}</b> <code>${esc(short(item.command, 200))}</code>${runningOf(item) ? spin : ''}` +
          outputBlock(item.output || (runningOf(item) ? '' : '(no output)'), { key: ctx.key(key), is: ctx.open(key) }, '  └ ', 4) +
          (failedOf(item) && Number.isFinite(item.exitCode) ? `<div class="vt-indent vt-err">    exit ${item.exitCode}</div>` : '') + '</div>'); break;
        case 'edit': out.push(`<div class="vt-row"><span class="vt-dot ok">•</span><b>Edited</b> ` + (item.files || []).map((file) =>
          `${esc(file.path)}${Number.isFinite(file.added) ? ` <span class="vt-add">(+${file.added}</span> <span class="vt-del">-${file.removed})</span>` : file.change ? ` <span class="vt-dim">(${esc(file.change)})</span>` : ''}`).join(', ') + '</div>'); break;
        case 'plan': out.push(`<div class="vt-row"><span class="vt-dot">•</span><b>Updated Plan</b><div class="vt-indent">${planList(item.steps, ['✔', '□', '□'])}</div></div>`); break;
        case 'tool': out.push(`<div class="vt-row"><span class="vt-dot ${runningOf(item) ? 'run' : failedOf(item) ? 'fail' : 'ok'}">•</span><b>Called</b> ${esc(item.name)}(${esc(short(item.input, 140))})${runningOf(item) ? spin : ''}` +
          outputBlock(item.output, { key: ctx.key(key), is: ctx.open(key) }, '  └ ') + '</div>'); break;
        case 'search': out.push(`<div class="vt-row"><span class="vt-dot">•</span><b>Searched</b> ${esc(item.text)}</div>`); break;
        case 'retry': out.push(`<div class="vt-row vt-warn">■ ${esc(item.reason)}</div>`); break;
        case 'compaction': out.push(`<div class="vt-row vt-dim">• Context compacted</div>`); break;
        case 'error': out.push(`<div class="vt-row vt-err">■ ${esc(item.text)}</div>`); break;
        case 'turn': {
          const u = item.usage || {};
          out.push(`<div class="vt-rule"><span>Worked${Number.isFinite(item.durationMs) ? ' for ' + seconds(item.durationMs) : ''}</span></div>` +
            (Object.keys(u).length ? `<div class="vt-row vt-dim">Token usage: input ${tokens(u.input)}${u.cached ? ' (+ ' + tokens(u.cached) + ' cached)' : ''} · output ${tokens(u.output)}${u.reasoning ? ' (reasoning ' + tokens(u.reasoning) + ')' : ''}</div>` : ''));
          break;
        }
        default: break;
      }
    });
    flush();
    return out;
  }

  // ── Grok Build ──────────────────────────────────────────────────────────────────────────────────────────────
  function grok(items, ctx) {
    return items.map((item, index) => {
      const key = 'i' + index;
      const mark = runningOf(item) ? `<span class="vt-tri run">▸</span>` : failedOf(item) ? `<span class="vt-tri fail">✕</span>` : `<span class="vt-tri ok">✓</span>`;
      const time = item.durationMs ? `<span class="vt-dim"> · ${seconds(item.durationMs)}</span>` : '';
      switch (item.kind) {
        case 'session': return item.text ? `<div class="vt-rule"><span>${esc(item.text)}</span></div>` : '';
        case 'thinking': return `<details class="vt-row vt-think" data-vt="${esc(ctx.key(key))}" ${ctx.open(key) ? 'open' : ''}><summary><span class="vt-dim">◌ Thinking</span> <span class="vt-dim">${esc(short(item.text, 90))}</span></summary><div class="vt-thought">${esc(item.text)}</div></details>`;
        case 'message': return `<div class="vt-row vt-say"><div class="vt-md">${ctx.md(item.text)}</div></div>`;
        case 'command': return `<div class="vt-row">${mark}<b>${esc(item.label || 'Run Command')}</b> <code>${esc(short(item.command, 200))}</code>${time}${runningOf(item) ? spin : ''}` +
          outputBlock(item.output, { key: ctx.key(key), is: ctx.open(key) }, '  ', 4) + '</div>';
        case 'search': return `<div class="vt-row">${mark}<b>${esc(item.label || 'Web Search')}</b> ${esc(item.text || '…')}${item.found ? `<span class="vt-dim"> · ${item.found} sources</span>` : ''}${time}` +
          (item.sources?.length ? `<details class="vt-more" data-vt="${esc(ctx.key(key))}" ${ctx.open(key) ? 'open' : ''}><summary class="vt-dim vt-indent">sources</summary>${item.sources.map((url) => `<div class="vt-indent vt-dim">${esc(url)}</div>`).join('')}</details>` : '') + '</div>';
        case 'tool': return `<div class="vt-row">${mark}<b>${esc(item.label || item.tool || item.name)}</b> <span class="vt-dim">${esc(short(item.input, 160))}</span>${time}${runningOf(item) ? spin : ''}` +
          outputBlock(item.output, { key: ctx.key(key), is: ctx.open(key) }, '  ', 2) + '</div>';
        case 'edit': return `<div class="vt-row">${mark}<b>${esc(item.label || 'Edit')}</b> ${(item.files || []).map((file) => esc(file.path)).join(', ')}${time}</div>`;
        case 'plan': return `<div class="vt-row"><b>Plan</b><div class="vt-indent">${planList(item.steps, ['✓', '▸', '○'])}</div></div>`;
        case 'retry': return `<div class="vt-row vt-warn">↻ Retrying (${esc(item.attempt)}/${esc(item.max)})… ${esc(item.reason)}</div>`;
        case 'error': return `<div class="vt-row vt-err">✕ ${esc(item.text)}</div>`;
        case 'turn': {
          const u = item.usage || {};
          return `<div class="vt-rule"><span>Turn complete${item.durationMs ? ' · ' + seconds(item.durationMs) + ' API' : ''}${u.input ? ' · ' + tokens(u.input) + ' in / ' + tokens(u.output) + ' out' : ''}${Number.isFinite(item.costUsd) ? ' · $' + item.costUsd.toFixed(2) : ''}</span></div>`;
        }
        default: return '';
      }
    }).filter(Boolean);
  }

  // ── Antigravity ─────────────────────────────────────────────────────────────────────────────────────────────
  const AGY_VERB = { run_command: 'Ran command', read_file: 'Read', view_file: 'Read', list_dir: 'Listed', grep_search: 'Searched',
    find_by_name: 'Found', edit_file: 'Edited', write_to_file: 'Created', replace_file_content: 'Edited', multi_replace_file_content: 'Edited',
    read_url_content: 'Read URL', search_web: 'Searched web' };
  function antigravity(items, ctx) {
    const out = [];
    const plan = [...items].reverse().find((item) => item.kind === 'plan');
    if (plan) out.push(`<div class="vt-agy-plan"><div class="vt-dim">Task list</div>${planList(plan.steps, ['✓', '◐', '○'])}</div>`);
    items.forEach((item, index) => {
      const key = 'i' + index;
      const icon = runningOf(item) ? '<span class="vt-tri run">◐</span>' : failedOf(item) ? '<span class="vt-tri fail">✕</span>' : '<span class="vt-tri ok">✓</span>';
      const time = item.durationMs ? `<span class="vt-dim vt-right">${seconds(item.durationMs)}</span>` : '';
      switch (item.kind) {
        case 'session': out.push(`<div class="vt-rule"><span>conversation ${esc(String(item.session || '').slice(0, 8))}</span></div>`); break;
        case 'thinking': out.push(`<details class="vt-row vt-think" data-vt="${esc(ctx.key(key))}" ${ctx.open(key) ? 'open' : ''}><summary class="vt-dim">Thought</summary><div class="vt-thought">${esc(item.text)}</div></details>`); break;
        case 'message': out.push(`<div class="vt-row vt-say"><div class="vt-md">${ctx.md(item.text)}</div></div>`); break;
        case 'command': out.push(`<div class="vt-row vt-card">${icon}<b>${runningOf(item) ? 'Running command' : 'Ran command'}</b>${time}<pre class="vt-cmd">${esc(item.command)}</pre>${runningOf(item) ? spin : ''}` +
          outputBlock(String(item.output || '').replace(/^Created At:.*\n(?:Completed At:.*\n)?/, '').replace(/^\s*Command exited with code \d+\.\s*(?:Command output:\s*)?/, ''), { key: ctx.key(key), is: ctx.open(key) }, '', 4) + '</div>'); break;
        case 'edit': out.push(`<div class="vt-row">${icon}<b>${esc(AGY_VERB[item.tool] || 'Edited')}</b> ${(item.files || []).map((file) => `<code>${esc(base(file.path))}</code>`).join(', ')}${time}</div>`); break;
        // Antigravity names the file, not its whole path (the path is in the tooltip).
        case 'tool': out.push(`<div class="vt-row">${icon}<b>${esc(AGY_VERB[item.tool] || item.name)}</b> <span class="vt-dim" title="${esc(item.input)}">${esc(/^\/[^\s{]+$/.test(String(item.input || '')) ? base(item.input) : short(item.input, 140))}</span>${time}${runningOf(item) ? spin : ''}` +
          (failedOf(item) ? outputBlock(item.output, { key: ctx.key(key), is: ctx.open(key) }, '', 3) : '') + '</div>'); break;
        case 'search': out.push(`<div class="vt-row">${icon}<b>Searched web</b> ${esc(item.text)}${time}</div>`); break;
        case 'error': out.push(`<div class="vt-row vt-err">✕ ${esc(item.text)}</div>`); break;
        case 'turn': {
          const u = item.usage || {};
          out.push(`<div class="vt-rule"><span>${esc(item.status || 'Done')}${item.durationMs ? ' · ' + seconds(item.durationMs) : ''}${u.output ? ' · ' + tokens(u.input) + ' in / ' + tokens(u.output) + ' out' : ''}</span></div>`);
          break;
        }
        default: break;
      }
    });
    return out;
  }

  const VENDORS = { claude, lead: claude, codex, grok, antigravity, gemini: antigravity };
  // open: a Map of keys the person expanded or collapsed; md: the app's escaping markdown renderer.
  function render(vendor, activity, { key = 'vt', open = new Map(), running = false, md = (text) => esc(text).replace(/\n/g, '<br>') } = {}) {
    const items = activity?.items || [];
    if (!items.length) return running ? `<div class="vt vt-${esc(vendor)}"><div class="vt-row vt-dim">${spin} 启动中…</div></div>` : '';
    const ctx = { key: (id) => key + ':' + id, open: (id) => open.get(key + ':' + id) === true, md };
    const rows = (VENDORS[vendor] || antigravity)(items, ctx);
    const notes = [activity.truncated ? '只显示最近的记录' : '', activity.dropped ? `前面还有 ${activity.dropped} 条` : ''].filter(Boolean);
    return `<div class="vt vt-${esc(vendor)}">${notes.length ? `<div class="vt-row vt-dim">${notes.join('，')}</div>` : ''}${rows.join('')}` +
      (running && !items.some(runningOf) ? `<div class="vt-row vt-dim">${spin} 工作中…</div>` : '') + '</div>';
  }

  const api = { render };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AgentDeskTranscript = api;
})(typeof window !== 'undefined' ? window : null);
