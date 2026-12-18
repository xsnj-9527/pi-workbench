import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
const base=mkdtempSync(path.join(tmpdir(),'workbench-check-'));
const entry=new URL('./main.mjs',import.meta.url);
let owner;
async function open(){
 const child=spawn(process.execPath,[fileURLToPath(entry),'--state',base],{stdio:['pipe','pipe','inherit'],windowsHide:true});
 const lines=createInterface({input:child.stdout});
 const wait=new Map();
 let n=0;
 lines.on('line',s=>{const {id,result,error}=JSON.parse(s);const pair=wait.get(id);wait.delete(id);if(pair)error?pair[1](new Error(error)):pair[0](result)});
 child.on('exit',()=>{for(const [,reject] of wait.values())reject(Error('Engine stopped'));wait.clear()});
 owner=child;
 return (action,payload)=>new Promise((...pair)=>{wait.set(++n,pair);child.stdin.write(JSON.stringify({id:n,action,payload})+'\n')});
}
async function close(){
 if(owner?.exitCode===null){const done=new Promise(r=>owner.once('exit',r));owner.stdin.end();await done}
}
async function waitFor(query,phase){
 for(let i=0;i<150;i++){const r=await query('status');if(r.task?.phase===phase)return r;await new Promise(r=>setTimeout(r,75));}
 throw Error('Expected '+phase+': '+JSON.stringify(await query('status')));
}
function g(repo,...args){const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);return r.stdout}
let q=await open();
let mock;
try{
 assert.equal((await q('status')).task,null);
 await q('start',{mode:'demo',goal:'检索演练',interrupt:true});
 await waitFor(q,'paused');await close();q=await open();
 assert.equal((await q('status')).task.phase,'paused');
 await q('resume');assert.match((await waitFor(q,'review')).task.diff,/\+回归断言/);
 assert.equal((await q('test')).task.test.status,'passed');await close();q=await open();
 assert.equal((await q('status')).task.test.status,'passed');
 console.log('PASS demo pause, restart, resume, diff, test and persistence');
 if(process.argv.includes('--demo-only'))process.exit(0);
 const repo=mkdtempSync(path.join(tmpdir(),'workbench-fixture-'));g(repo,'init','-q','--template=');
 writeFileSync(path.join(repo,'README.md'),'Baseline\n');g(repo,'add','--','README.md');
 writeFileSync(path.join(repo,'.env'),'TOKEN=private-fixture');
 writeFileSync(path.join(repo,'notes.txt'),'An approved text file.\n');
 g(repo,'add','--','.env','notes.txt');
 g(repo,'-c','user.name=Test','-c','user.email=test@local','commit','-qm','baseline');
 writeFileSync(path.join(repo,'README.md'),'User uncommitted draft\n');
 let requestCount=0,probeCount=0,probeStatus=200;
 let redirectFirst=0,redirectTarget=0;
 mock=createServer(async (req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  if(req.url==='/redirect/chat/completions'){
   redirectFirst++;res.writeHead(307,{Location:'/redirect-target/chat/completions'});res.end();return;
  }
  if(req.url==='/redirect-target/chat/completions'){redirectTarget++;res.writeHead(500);res.end();return;}
  const body=JSON.parse(raw);
  assert.equal(req.url,'/v1/chat/completions');
  assert.equal(req.headers.authorization,'Bearer mock-not-a-real-key');
  assert.equal(body.model,'test-model');
  if(body.stream===false){
   probeCount++;
   assert.deepEqual(body.messages,[{role:'user',content:'Reply briefly with OK.'}]);
   assert.equal(body.max_tokens,12);
   const errors={400:{code:'model_not_found'},401:{code:'invalid_api_key'},429:{code:'insufficient_quota'},503:{code:'unavailable'}};
   res.writeHead(probeStatus,{'content-type':'application/json'});
   res.end(JSON.stringify(probeStatus===200?{choices:[{message:{content:'OK'}}]}:{error:errors[probeStatus]}));
   return;
  }
  assert.equal(body.stream,true);
  assert.deepEqual(body.tools.map(t=>t.function.name),['list_project','read_text','save_text']);
  requestCount++;
  if(requestCount===2){res.writeHead(429,{'content-type':'application/json'});res.end('{"error":{"message":"quota exceeded","type":"rate_limit"}}');return}
  const delta=requestCount===1?{role:'assistant',tool_calls:[{index:0,id:'call_1',type:'function',function:{name:'save_text',arguments:JSON.stringify({path:'README.md',text:'Baseline\nOffline model evidence\n'})}}]}:{role:'assistant',content:'本地模拟已完成。'};
  const packet=(delta,finish_reason)=>JSON.stringify({id:'chatcmpl-mock',object:'chat.completion.chunk',created:1,model:'test-model',choices:[{index:0,delta,finish_reason}]});
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+packet(delta,null)+'\n\ndata: '+packet({},requestCount===1?'tool_calls':'stop')+'\n\ndata: [DONE]\n\n');
 });
 await new Promise(r=>mock.listen(0,'127.0.0.1',r));
 const configure={provider:'local-mock',model:'test-model',baseURL:'http://127.0.0.1:'+mock.address().port+'/v1',apiKey:'mock-not-a-real-key'};
 for(const [status,expected] of [[200,'passed'],[400,'model'],[401,'auth'],[429,'quota'],[503,'service']]){
  probeStatus=status;
  assert.equal((await q('probe_connection',configure)).code,expected);
 }
 assert.equal(probeCount,5);assert.equal((await q('status')).configured,false);
 await q('configure',configure);
 await assert.rejects(q('start',{mode:'live',repo,goal:'fixture'}),/共享范围/);
 const old=await q('inspect_project',{repo});
 assert.deepEqual(old.files,['README.md','notes.txt']);assert.equal(old.skipped,1);assert.equal(requestCount,0);
 await assert.rejects(q('start',{mode:'live',planId:old.id,goal:'fixture',allowSource:false}),/共享范围/);
 g(repo,'-c','user.name=Test','-c','user.email=test@local','commit','-qm','moved head','--allow-empty');
 await assert.rejects(q('start',{mode:'live',planId:old.id,goal:'fixture',allowSource:true}),/提交已变化/);
 const plan=await q('inspect_project',{repo});
 assert.notEqual(plan.head,old.head);assert.equal(requestCount,0);
 await q('start',{mode:'live',planId:plan.id,allowSource:true,goal:'Add Offline model evidence to README.md'});
 const paused=await waitFor(q,'paused');
 assert.equal(requestCount,2,'429 must not retry: '+JSON.stringify(paused.task.events));
 assert.match(paused.task.diff,/\+Offline model evidence/);
 assert.match(paused.task.events.at(-1).text,/限流|额度/);
 assert.equal(readFileSync(path.join(repo,'README.md'),'utf8'),'User uncommitted draft\n');
 assert.equal(readFileSync(path.join(paused.task.workspace,'README.md'),'utf8'),'Baseline\nOffline model evidence\n');
 assert.doesNotMatch(readFileSync(path.join(base,'state.json'),'utf8'),/mock-not-a-real-key/);
 await close();q=await open();
 assert.equal((await q('status')).configured,false);
 await q('configure',{...configure,model:'another-model'});
 await assert.rejects(q('resume'),/原来的模型/);
 await q('configure',configure);
 await q('resume');const review=await waitFor(q,'review');
 assert.equal(requestCount,3);assert.match(review.task.diff,/\+Offline model evidence/);
 assert.equal(review.task.test,null);
 assert.equal(review.task.source.head,plan.head);
 const exported=await q('export_patch');
 assert.match(readFileSync(exported.path,'utf8'),/\+Offline model evidence/);
 const fixture=path.join(base,'apply');mkdirSync(fixture);
 g(fixture,'init','-q','--template=');writeFileSync(path.join(fixture,'README.md'),'Baseline\n');
 g(fixture,'apply','--check',exported.path);g(fixture,'apply',exported.path);
 assert.equal(readFileSync(path.join(fixture,'README.md'),'utf8').replace(/\r\n/g,'\n'),'Baseline\nOffline model evidence\n');
 assert.equal(readFileSync(path.join(repo,'README.md'),'utf8'),'User uncommitted draft\n');
 const status=await q('status');assert.equal(status.profiles.length,2);assert.equal(status.recentProjects.length,1);
 console.log('PASS provider diagnostics, confirmed read scope, skipped secret, pinned HEAD, provider identity, usable Git patch');
 await assert.rejects(q('test'),/不会运行/);
 console.log('PASS Pi tool call, exact 429 budget, disk isolation, no stored key, config re-entry and resume');
 await q('configure',{...configure,baseURL:configure.baseURL.replace('/v1','/redirect')});
 const redirectPlan=await q('inspect_project',{repo});
 await q('start',{mode:'live',planId:redirectPlan.id,allowSource:true,goal:'Redirect fixture'});
 await waitFor(q,'paused');
 assert.equal(redirectFirst,1);
 assert.equal(redirectTarget,0);
 console.log('PASS task requests refuse provider redirects');

} finally {await close();await new Promise(r=>mock?mock.close(r):r());}

