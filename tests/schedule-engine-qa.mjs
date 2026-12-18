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

const root=mkdtempSync(path.join(tmpdir(),'Pi050-schedule-qa-'));
const repo=path.join(root,'fixture'), state=path.join(root,'state');
const main=fileURLToPath(new URL('../src-tauri/runtime/engine/main.mjs',import.meta.url));
const key='pi050-local-test-not-a-real-credential';
let worker, calls=0;
const faults=[];
const mock=createServer(async(req,res)=>{
 try{
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw);
  assert.equal(req.url,'/v1/chat/completions');
  assert.equal(req.headers.authorization,'Bearer '+key);
  assert.equal(body.model,'schedule-qa');
  assert.equal(body.stream,true);
  assert.doesNotMatch(raw,/Uncommitted private fixture/);
  calls++;
  const packet=(delta,finish_reason)=>JSON.stringify({id:'chatcmpl-schedule-local',object:'chat.completion.chunk',created:1,model:'schedule-qa',choices:[{index:0,delta,finish_reason}]});
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+packet({role:'assistant',content:'定时任务模拟完成'},null)+'\n\ndata: '+packet({},'stop')+'\n\ndata: [DONE]\n\n');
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
  pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({id,action,payload})+'\n');
 });
}
async function close(){
 if(worker?.exitCode!==null)return;
 const exited=once(worker,'exit');worker.stdin.end();await exited;
}
async function waitUntil(q,predicate){
 const deadline=Date.now()+8500;let s;
 while(Date.now()<deadline){s=await q('status');if(predicate(s))return s;await sleep(75);}
 throw Error('Expected state not observed: '+JSON.stringify(s));
}
const info=(s,id)=>s.schedules.find(x=>x.id===id);
const planPayload=(opts)=>({goal:'定时任务集成验收',dueAt:Date.now()+1600,repeat:'once',allowSource:true,approveSchedule:true,...opts});
try{
 mkdirSync(repo);git('init','-q','--template=');
 const readme=path.join(repo,'README.md');
 const commit=(label)=>git('-c','user.name=Schedule QA','-c','user.email=qa@loopback.test','commit','-qm',label);
 writeFileSync(readme,'Baseline\n');git('add','README.md');commit('baseline');
 writeFileSync(readme,'Uncommitted private fixture\n');
 await new Promise(r=>mock.listen(0,'127.0.0.1',r));
 const config={baseURL:'http://127.0.0.1:'+mock.address().port+'/v1',apiKey:key,model:'schedule-qa'};
 let q=open(), r=await q('configure',config), providerId=r.connection.id;
 let plan=await q('inspect_project',{repo});
 const bad=planPayload({planId:plan.id,providerId:'wrong'});
 await assert.rejects(q('schedule_create',bad),/模型/);
 await assert.rejects(q('schedule_create',{...bad,providerId,approveSchedule:false}),/确认/);
 r=await q('schedule_create',planPayload({planId:plan.id,providerId}));
 const first=r.schedules[0].id;
 assert.match(r.schedules[0].source.digest,/^[a-f0-9]{64}$/);
 assert.equal(r.task,null);assert.equal(calls,0);
 r=await waitUntil(q,s=>info(s,first)?.lastRun?.status==='completed');
 assert.equal(r.task.schedule.id,first);
 assert.equal(r.task.phase,'review');assert.equal(r.task.swarm,undefined);
 assert.equal(info(r,first).enabled,false);assert.equal(calls,1);
 assert.equal(readFileSync(readme,'utf8'),'Uncommitted private fixture\n');
 const taskId=r.task.id;
 assert.doesNotMatch(readFileSync(path.join(state,'state.json'),'utf8'),new RegExp(key));

 plan=await q('inspect_project',{repo});
 r=await q('schedule_create',planPayload({planId:plan.id,providerId}));
 const changed=r.schedules[0].id;

 git('-c','user.name=Schedule QA','-c','user.email=qa@loopback.test','commit','--allow-empty','-qm','advance head');
 r=await waitUntil(q,s=>info(s,changed)?.lastRun?.status==='blocked');
 assert.match(info(r,changed).lastRun.detail,/变化/);
 assert.equal(r.task.id,taskId);assert.equal(calls,1);

 plan=await q('inspect_project',{repo});
 const missedPayload=planPayload({planId:plan.id,providerId});
 r=await q('schedule_create',missedPayload);
 const missed=r.schedules[0].id;
 await close();
 await sleep(Math.max(0,missedPayload.dueAt-Date.now()+100));
 q=open();await q('configure',config);
 r=await waitUntil(q,s=>info(s,missed)?.lastRun?.status==='missed');
 assert.equal(r.task.id,taskId);assert.equal(calls,1);
 assert.equal(info(r,missed).enabled,false);
 assert.equal(faults.length,0);
 console.log('PASS packaged runtime: one model request and one scheduled task; changed HEAD and missed offline slot made no requests');

}catch(e){console.error(e.stack);process.exitCode=1;}
finally{if(worker?.exitCode===null)await close();if(mock.listening)await new Promise(r=>mock.close(r));}
