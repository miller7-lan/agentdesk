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
  assert.equal(h.target(root,dest).state,'launched');h.target(root,dest,'ack');assert.equal(h.target(root,dest).state,'acked');
});
