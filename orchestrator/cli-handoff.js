// Metadata and evidence are private to the device. Only a single revision is mounted in the target CLI.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const providers = ['claude', 'codex', 'grok', 'antigravity'];
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
function clean(text) {
  return require('./summary').redact(text).replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[已脱敏]')
    .replace(/(?:sk-[\w-]{10,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|Bearer\s+[\w.+/=:-]+|https?:\/\/[^\s/@]+:[^\s/@]+@)/gi, '[已脱敏]')
    .replace(/((?:api[_-]?key|password|token|secret)\s*[:=]\s*)["']?[^\s"',;]+/gi, '$1[已脱敏]');
}
function transcript(root, provider, session) {
  if (!['claude', 'codex'].includes(provider) || !session) return '';
  try { return execFileSync('python3', [path.join(__dirname, 'cli-transcript.py'), path.join(root, 'home', provider), provider, session],
    { encoding: 'utf8', timeout: 4000, maxBuffer: 5 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; }
}
function extract(text) {
  const users = [], commands = [], failures = [], paths = new Set();
  let last = '';
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const msg = row.message || (row.type === 'response_item' ? row.payload : null);
    if (!msg) continue;
    const content = typeof msg.content === 'string' ? [{ text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
    const words = clean(content.map((v) => v.text || '').filter(Boolean).join('\n'));
    if (words && msg.role === 'user') users.push(words.slice(0, 12000));
    if (words && msg.role === 'assistant') last = words.slice(-1500);
    for (const call of [...content, msg]) {
      let args = call.input;
      if (!args && typeof call.arguments === 'string') { try { args = JSON.parse(call.arguments); } catch {} }
      if (typeof (args?.command || args?.cmd) === 'string') commands.push(clean(args.command || args.cmd).slice(0, 2000));
      if (typeof args?.file_path === 'string' && /write|edit/i.test(call.name)) paths.add(clean(args.file_path).slice(0, 500));
      const out = typeof call.output === 'string' ? call.output : typeof call.content === 'string' ? call.content : '';
      if (call.is_error || /(?:exit(?:ed with)? code|process exited with code)\s*[:=]?\s*[1-9]/i.test(out)) failures.push(clean(out.split('\n').slice(-40).join('\n')).slice(-2000));
    }
  }
  return { users, commands, failures, paths: [...paths], last };
}
function fields(words) {
  const [op, from, source, to, target, project, model, effort] = words;
  if (words.length !== 8 || op !== 'handoff' || from === to || ![from,to].every(v => providers.includes(v)) ||
      ![source,target,project].every(v => id.test(v)) || !/^(?:-|[a-zA-Z0-9][\w.-]{0,99})$/.test(model) ||
      !['-', 'low','medium','high','xhigh','max'].includes(effort)) throw Error('handoff_invalid');
  return { from, source, to, target, project, model, effort };
}
function database(root) {
  const dir = path.join(root,'continuity');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const db = new DatabaseSync(path.join(dir,'state.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS transfers(id TEXT PRIMARY KEY, chain TEXT, rev INTEGER, project TEXT,
      src TEXT, dest TEXT UNIQUE, model TEXT, effort TEXT, state TEXT, created INTEGER, tokens INTEGER, acked INTEGER);`);
  db.exec('CREATE TABLE IF NOT EXISTS pc_runs(chat TEXT, at INTEGER, cmd TEXT, code INTEGER, seconds REAL)');
  return db;
}
const key = (p,c) => p + ':' + c;
function pcRun(root, chat, command, code, started) {
  const db=database(root);
  try {
    db.prepare('INSERT INTO pc_runs VALUES(?,?,?,?,?)').run(chat,Date.now(),clean(command).slice(0,2000),code,(Date.now()-started)/1000);
    db.prepare('DELETE FROM pc_runs WHERE chat=? AND rowid NOT IN (SELECT rowid FROM pc_runs WHERE chat=? ORDER BY rowid DESC LIMIT 500)').run(chat,chat);
    db.prepare('DELETE FROM pc_runs WHERE at < ?').run(Date.now()-30*86400000);
  } finally { db.close(); }
}
function prepare(root, req, record, gitSummary = '') {
  if (!record || record.projectId !== req.project) throw Error('请先在当前项目重新连接一次原单聊，再转交');
  const db = database(root);
  try {
    db.exec('BEGIN IMMEDIATE');
    const src = key(req.from,req.source), dest = key(req.to,req.target);
    const expired = db.prepare('SELECT chain FROM transfers GROUP BY chain HAVING MAX(created) < ?').all(Date.now()-30*86400000);
    for (const {chain} of expired) {
      db.prepare('DELETE FROM transfers WHERE chain=?').run(chain);
      fs.rmSync(path.join(root,'continuity',chain),{recursive:true,force:true});
    }
    const old = db.prepare('SELECT * FROM transfers WHERE dest=? OR (src=? AND project=? AND state IN (\'preparing\',\'launched\')) ORDER BY created DESC LIMIT 1').get(dest,src,req.project);
    if (old) {
      if (old.model !== req.model || old.effort !== req.effort || old.src !== src || old.project !== req.project || !old.dest.startsWith(req.to+':')) throw Error('handoff_conflict');
      db.exec('COMMIT'); return old;
    }
    if (fs.existsSync(path.join(root,'chats',req.to+'-'+req.target+'.json'))) throw Error('目标单聊已存在');
    const prev = db.prepare('SELECT chain FROM transfers WHERE dest=? AND project=?').get(src,req.project);
    const chain = prev?.chain || randomUUID();
    const rev = db.prepare('SELECT COALESCE(MAX(rev),0)+1 n FROM transfers WHERE chain=?').get(chain).n;
    const hid = randomUUID();
    const raw = transcript(root,req.from,record.session);
    const e = extract(raw);
    const runs=db.prepare('SELECT cmd,code,seconds FROM pc_runs WHERE chat=? ORDER BY at').all(src);
    for (const run of runs) {
      const line=run.cmd+' (exit '+run.code+', '+run.seconds+'s)';
      e.commands.push(line);
      if (run.code) e.failures.push(line);
    }
    const marker = '[AgentDesk 交接 h-' + hid + ' r' + rev + ']';
    const summary = [marker,'接续 '+req.from+' 的工作。','用户目标：'+(e.users[0]?.slice(0,600)||'未取到'),
      '最新要求：'+(e.users.slice(-3).map(v=>v.slice(0,300)).join('\n')||'未取到'),
      '原 AI 停下时：'+(e.last.slice(-400)||'未取到'),'已改文件：'+e.paths.slice(-10).join(', ').slice(0,240),
      '失败记录：'+(e.failures.at(-1)?.slice(-160)||'无'),'未确认：'+(raw?'仅采集最近 4 MiB。':'原会话记录读不到。')+(gitSummary?'':'未取到 Git 状态。'),
      '证据见 /handoff/INDEX.md。以用户最新要求和实际核验为准，交接记录可能过时。先核对文件和最新要求，再继续。'].join('\n');
    const dir = path.join(root,'continuity',chain,'r'+rev);
    // If a process died after publishing the folder but before committing SQLite, no reader can reference it.
    fs.rmSync(dir,{recursive:true,force:true});
    const tmp = dir+'-'+hid;
    fs.mkdirSync(tmp,{recursive:true,mode:0o700});
    const files = {'HANDOFF.md':summary,'user-messages.md':e.users.join('\n\n'),'commands.md':e.commands.join('\n'),
      'failures.md':e.failures.join('\n'),'changes.md':[clean(gitSummary)||'Git 状态未取到',...e.paths].join('\n')};
    files['INDEX.md']=Object.keys(files).map(n=>'- '+n).join('\n');
    for(const [n,v] of Object.entries(files)) fs.writeFileSync(path.join(tmp,n),Buffer.from(v||'未取到').subarray(0,256*1024),{mode:0o600});
    fs.renameSync(tmp,dir);
    db.prepare("INSERT INTO transfers VALUES(?,?,?,?,?,?,?,?,'preparing',?,?,NULL)").run(hid,chain,rev,req.project,src,dest,req.model,req.effort,Date.now(),Math.ceil(Buffer.byteLength(summary)/2));
    db.exec('COMMIT');
    return {id:hid,dest};
  } finally { db.close(); }
}
function hasReceipt(raw, handoffId) {
  return Boolean(raw && handoffId && extract(raw).users.some(v => v.startsWith('[AgentDesk 交接 h-' + handoffId + ' ')));
}
function target(root, req, action) {
  const db = database(root);
  try {
    const row=db.prepare('SELECT * FROM transfers WHERE dest=? AND project=?').get(key(req.provider,req.chatId),req.projectId);
    if (!row) return null;
    if (action === 'launch') db.prepare("UPDATE transfers SET state='launched' WHERE id=? AND state='preparing'").run(row.id);
    if (action === 'resend' && row.state === 'launched') db.prepare("UPDATE transfers SET state='preparing' WHERE id=?").run(row.id);
    if (action === 'ack') db.prepare("UPDATE transfers SET state='acked', acked=? WHERE id=? AND state='launched'").run(Date.now(),row.id);
    const fresh = action ? db.prepare('SELECT * FROM transfers WHERE id=?').get(row.id) : row;
    return {...fresh,dir:path.join(root,'continuity',fresh.chain,'r'+fresh.rev)};
  } finally { db.close(); }
}
module.exports={clean,extract,fields,hasReceipt,prepare,target,transcript,pcRun};
