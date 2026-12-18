import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';

const root=mkdtempSync(path.join(tmpdir(),'Pi060-skills-qa-'));
const repo=path.join(root,'fixture'),state=path.join(root,'state');
const main=fileURLToPath(new URL('../src-tauri/runtime/engine/main.mjs',import.meta.url));
const key='pi060-fake-test-credential';
const baseline='OFFLINE_FIXTURE_MARKER committed project launch instructions';
const privateDraft='UNCOMMITTED_PRIVATE_FIXTURE_NOT_SHARED';
const recipe={objective:'验证启动说明可用',prerequisites:['已打开测试工作副本'],steps:[{action:'打开 README.md 中的启动说明',expected:'看到启动前置要求',evidence:'截图启动说明'}],cleanup:['关闭临时窗口']};
let worker, mode='investigation', calls=0;
const faults=[];
const perMode=new Map();
const mock=createServer(async(req,res)=>{
 try{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);
  assert.equal(req.url,'/v1/chat/completions');
  assert.equal(req.headers.authorization,'Bearer '+key);
  assert.equal(body.model,'skills-qa');
  assert.equal(body.stream,true);
  assert.deepEqual(body.tools.map(t=>t.function.name),['list_project','read_text']);
  assert.doesNotMatch(raw,new RegExp(privateDraft));
  const step=(perMode.get(mode)||0)+1;
  perMode.set(mode,step);calls++;
  const tool=step===1;
  if(!tool)assert.match(raw,new RegExp(baseline));
  const delta=tool
   ?{role:'assistant',tool_calls:[{index:0,id:'qa_read',type:'function',function:{name:'read_text',arguments:JSON.stringify({path:'README.md'})}}]}
   :{role:'assistant',content:mode==='investigation'?'结论：README.md 含提交版启动说明。未运行测试。':mode==='valid'?JSON.stringify(recipe):'broken non-JSON'};
  const packet=(payload,finish_reason)=>JSON.stringify({id:'chatcmpl-skills-local',object:'chat.completion.chunk',created:1,model:'skills-qa',choices:[{index:0,delta:payload,finish_reason}]});
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+packet(delta,null)+'\n\ndata: '+packet({},tool?'tool_calls':'stop')+'\n\ndata: [DONE]\n\n');
 }catch(e){faults.push(e);res.writeHead(500);res.end();}
});
function git(...args){
 const out=spawnSync('git',['-C',repo,...args],{windowsHide:true,encoding:'utf8'});
 assert.equal(out.status,0,out.stderr||out.error?.message);return out.stdout.trim();
}
function open(){
 const child=spawn(process.execPath,[main,'--state',state],{stdio:['pipe','pipe','inherit'],windowsHide:true});
 worker=child;let next=0;const pending=new Map();
 const output=createInterface({input:child.stdout});
 output.on('line',line=>{
  const {id,result,error}=JSON.parse(line),pair=pending.get(id);if(!pair)return;
  pending.delete(id);clearTimeout(pair.timer);
  if(error)pair.reject(new Error(error));else pair.resolve(result);
 });
 child.on('exit',()=>{for(const {timer,reject} of pending.values()){clearTimeout(timer);reject(Error('Engine stopped'));}pending.clear();});
 return (action,payload)=>new Promise((resolve,reject)=>{
  const id=++next,timer=setTimeout(()=>{pending.delete(id);reject(Error('Engine timeout: '+action));},7000);
  pending.set(id,{reject,resolve,timer});child.stdin.write(JSON.stringify({id,action,payload})+'\n');
 });
}
async function close(){
 if(worker?.exitCode!==null)return;
 const exited=once(worker,'exit');worker.stdin.end();await exited;
}
async function waitUntil(q,predicate){
 const deadline=Date.now()+8000;let s;
 while(Date.now()<deadline){s=await q('status');if(predicate(s))return s;await sleep(65);}
 throw Error('Expected task state not observed: '+JSON.stringify(s));
}
try{
 mkdirSync(repo);git('init','-q','--template=');
 const readme=path.join(repo,'README.md');
 writeFileSync(readme,baseline+'\n');git('add','README.md');
 git('-c','user.name=Skills QA','-c','user.email=qa@loopback.test','commit','-qm','baseline');
 writeFileSync(readme,privateDraft+'\n');
 await new Promise(r=>mock.listen(0,'127.0.0.1',r));
 const q=open();
 const config={baseURL:'http://127.0.0.1:'+mock.address().port+'/v1',apiKey:key,model:'skills-qa'};
 const r=await q('configure',config),providerId=r.connection.id;
 async function start(skill){
  const plan=await q('inspect_project',{repo});
  assert.deepEqual(plan.files,['README.md']);
  return q('start',{mode:'live',goal:'检查 README 的启动说明',skill,providerId,planId:plan.id,allowSource:true,swarm:true});
 }
 await start('investigation');
 let x=await waitUntil(q,s=>s.task?.phase==='review');
 assert.equal(x.task.skill,'investigation');
 assert.equal(x.task.swarm,undefined);
 assert.equal(x.task.diff,'');assert.equal(x.task.test,null);
 assert.match(x.task.events.findLast(e=>e.kind==='result').text,/README.md/);
 assert.equal(readFileSync(path.join(x.task.workspace,'README.md'),'utf8'),baseline+'\n');
 await assert.rejects(q('export_recipe'),/没有可导出/);

 mode='valid';await start('verification');
 x=await waitUntil(q,s=>s.task?.phase==='review');
 assert.equal(x.task.skill,'verification');
 assert.equal(x.task.swarm,undefined);
 assert.equal(x.task.diff,'');assert.equal(x.task.test,null);
 assert.deepEqual(x.task.recipe,{status:'candidate',...recipe});
 assert.match(x.task.recipeMarkdown,/未执行 \/ 未验证/);
 assert.match(x.task.events.findLast(e=>e.kind==='result').text,/尚未执行/);
 const exported=await q('export_recipe');
 assert.match(exported.path,/\.md$/);
 assert.equal(readFileSync(exported.path,'utf8'),x.task.recipeMarkdown);
 assert.match(x.task.recipeMarkdown,/拟采集证据：截图启动说明/);
 assert.equal(readFileSync(path.join(x.task.workspace,'README.md'),'utf8'),baseline+'\n');

 mode='invalid';await start('verification');
 x=await waitUntil(q,s=>s.task?.phase==='paused');
 assert.match(x.task.events.at(-1).text,/未生成有效/);
 assert.ok(!x.task.recipe);assert.ok(!x.task.recipeMarkdown);
 assert.equal(x.task.diff,'');assert.equal(x.task.test,null);
 await assert.rejects(q('export_recipe'),/没有可导出/);
 assert.equal(readFileSync(readme,'utf8'),privateDraft+'\n');
 assert.equal(readFileSync(path.join(x.task.workspace,'README.md'),'utf8'),baseline+'\n');
 assert.equal(calls,6);assert.deepEqual(faults,[]);
 console.log('PASS packaged runtime: both skill toolsets read-only; result and unverified Markdown export; invalid response paused without export; original unchanged');
}catch(e){console.error(e.stack);if(faults.length)console.error(faults);process.exitCode=1;}
finally{if(worker?.exitCode===null)await close();if(mock.listening)await new Promise(r=>mock.close(r));}
