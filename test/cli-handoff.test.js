const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const h=require('../orchestrator/cli-handoff');
const req=h.fields('handoff claude old codex new project - high'.split(' '));
test('extracts messages and evidence, redacting secrets before transfer',()=>{
  const records=[{message:{role:'user',content:'ship the build'}},{message:{role:'assistant',content:[{type:'tool_use',name:'Edit',input:{file_path:'source.js'}}]}},
    {type:'response_item',payload:{type:'function_call',arguments:JSON.stringify({cmd:'echo sk-abcdefghijklmnop'})}},
    {type:'response_item',payload:{type:'function_call_output',output:'Process exited with code 7'}},
    {type:'response_item',payload:{role:'assistant',content:[{text:'build failed'}]}}];
  const e=h.extract(records.map(v=>JSON.stringify(v)).join('\n'));
  assert.deepEqual(e.users,['ship the build']);assert.deepEqual(e.paths,['source.js']);assert.equal(e.failures.length,1);
  assert.equal(e.last,'build failed');assert.doesNotMatch(e.commands[0],/abcdefghijklmnop/);
});
test('device and project binding, replay and receipt states',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'handoff-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  assert.throws(()=>h.prepare(root,req,{projectId:'different'}));
  const a=h.prepare(root,req,{projectId:'project'});const b=h.prepare(root,req,{projectId:'project'});
  assert.equal(a.id,b.id);
  const dest={provider:'codex',chatId:'new',projectId:'project'};
  assert.equal(h.target(root,{...dest,projectId:'other'}),null);
  assert.equal(h.target(path.join(root,'other-device'),dest),null);
  const row=h.target(root,dest,'launch');assert.match(fs.readFileSync(path.join(row.dir,'HANDOFF.md'),'utf8'),/原会话记录读不到/);
  assert.equal(row.state,'launched');
  const acked=h.target(root,dest,'ack');
  assert.equal(acked.state,'acked');
  assert.ok(Number.isFinite(acked.acked));
  assert.equal(h.hasReceipt(JSON.stringify({message:{role:'user',content:'[AgentDesk 交接 h-'+a.id+' r1]\n接续'}}), a.id), true);
  assert.equal(h.hasReceipt(JSON.stringify({message:{role:'user',content:'other'}}), a.id), false);
});

test('findNewSession parses >64KB Codex session_meta lines and normalizes /pc sandbox cwds',t=>{
  const cli=require('../orchestrator/agentdesk-cli');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'codex-home-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const dayDir=path.join(home,'.codex','sessions','2026','11','30');
  fs.mkdirSync(dayDir,{recursive:true});
  const sid='01a22a65-e6b7-74a3-9ba5-841fa2f862ca';
  const hugeSkills='x'.repeat(210*1024);
  const line1=JSON.stringify({type:'session_meta',payload:{id:sid,cwd:'/pc/Users/alice/work/repo',host_skills:hugeSkills}});
  const line2=JSON.stringify({type:'response_item',payload:{role:'user',content:[{type:'input_text',text:'hi'}]}});
  const file=path.join(dayDir,`rollout-2026-11-30T03-00-58-${sid}.jsonl`);
  fs.writeFileSync(file,line1+'\n'+line2+'\n');
  const started=Date.now()-5000;
  assert.equal(cli.findNewSession('codex',{home,cwd:'/Users/alice/work/repo',since:started}),sid);
  assert.equal(cli.normalizeSandboxCwd('/pc/C:/Users/bob/app'),'/c/Users/bob/app');
  assert.equal(cli.normalizeSandboxCwd('/pc/Volumes/Data/proj'),'/Volumes/Data/proj');
});

test('native-cli handoff dialog keeps Enter bound to confirm and uses per-chat opening tracking',()=>{
  const src=fs.readFileSync(path.join(__dirname,'..','src','native-cli.js'),'utf8');
  assert.doesNotMatch(src,/<button class="btn" value="cancel">/);
  assert.match(src,/<button type="button" class="btn" data-handoff-close>取消<\/button><button type="submit" class="btn primary" value="ok">确认转交<\/button>/);
  assert.match(src,/const opening = new Set\(\);/);
  assert.doesNotMatch(src,/\blet busy = false;/);
  assert.match(src,/dialog\.querySelectorAll\('#toast, \.upload-panel'\)/);
  assert.match(src,/if \(event\.state === 'ready' && !stepConv\) \{ watchReceipt\(conversation\(\)\); flushUploads\(\); \}/);
});

test('a broken resumed CLI retries once then starts fresh with the unacknowledged handoff', t => {
  const { startupRecovery, resetConversation } = require('../orchestrator/agentdesk-cli');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dest = { provider: 'codex', chatId: 'new', projectId: 'project' };
  h.prepare(root, req, { projectId: 'project' });
  const transfer = h.target(root, dest, 'launch');
  const material = fs.readFileSync(path.join(transfer.dir, 'HANDOFF.md'), 'utf8');
  const next = startupRecovery();
  assert.equal(next(true, false), 'retry');
  assert.equal(next(true, false), 'fresh');
  const record = { session: 'broken', started: true };
  resetConversation(root, dest, record, transfer);
  assert.deepEqual(record, { session: null, started: false });
  const pending = h.target(root, dest);
  assert.equal(pending.state, 'preparing');
  assert.equal(fs.readFileSync(path.join(pending.dir, 'HANDOFF.md'), 'utf8'), material);
  assert.equal(next(false, false), null);
  assert.equal(next(true, false), null);
  const unopened = startupRecovery();
  assert.equal(unopened(false, false), 'retry');
  assert.equal(unopened(false, false), null);
  assert.equal(startupRecovery()(true, true), null);
  for (const provider of ['claude', 'grok', 'antigravity']) {
    resetConversation(root, { ...dest, provider }, record, null);
    if (provider === 'antigravity') assert.equal(record.session, null);
    else assert.match(record.session, /^[a-f0-9-]{36}$/);
  }
});
