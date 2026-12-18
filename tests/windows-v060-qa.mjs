import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {createServer as serveHTTP} from 'node:http';
import path from 'node:path';
const exe=path.resolve(process.argv[2]);
const out=path.resolve(process.argv[3]);
const profile=mkdtempSync(path.join(tmpdir(),'PiWorkbench-QA-'));
const nap=(n=220)=>new Promise(r=>setTimeout(r,n));
let child,ws; const pw=path.join(process.env.SystemRoot||'C:/Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
async function exact(){
 const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;
}
async function until(fn,report){
 const start=Date.now(); let last;
 while(Date.now()-start<30000){try{const v=await fn();if(v)return v}catch(e){last=e}await nap()}
 throw Error(report+(last?' '+last.message:''));
}
async function start(){
 const port=await exact();
 child=spawn(exe,[],{cwd:path.dirname(exe),windowsHide:true,stdio:'ignore',env:{...process.env,
 WEBVIEW2_USER_DATA_FOLDER:profile,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+port+' --remote-debugging-address=127.0.0.1'}});
 child.on('error',e=>console.error('Launch failed:',e.code));
 const host='http://127.0.0.1:'+port;
 console.log('PID='+child.pid+' port='+port); const target=await until(async()=>{const r=await (await fetch(host+'/json/list',{signal:AbortSignal.timeout(1500)})).json();return r.find(x=>x.type==='page'&&/^https?:\/\/tauri\.localhost/.test(x.url));},'WebView2 was not ready');
 console.log('Native WebView2 found '+target.url); ws=new WebSocket(target.webSocketDebuggerUrl.replace(/^ws:\/\/localhost/,'ws://127.0.0.1'));
 await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true})});
 await until(async()=> await ev('ready===true'),'Task UI not ready');
}
let seq=0;
function call(method,params={}){
 const id=++seq, sock=ws;
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{sock.removeEventListener('message',handler);reject(Error('CDP timeout '+method))},6000);
  function handler({data}){const r=JSON.parse(data);if(r.id!==id)return;clearTimeout(timer);sock.removeEventListener('message',handler);r.error?reject(Error(r.error.message)):resolve(r.result)}
  sock.addEventListener('message',handler);sock.send(JSON.stringify({id,method,params}));
 });
}
async function ev(expression){
 const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
 if(r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);
 return r.result.value;
}
async function close(){
 if(ws){ws.close();ws=null;}
 if(!child||child.exitCode!==null)return;
 const closing=spawnSync(pw,['-NoProfile','-Command',"$p=Get-Process -Id "+child.pid+" -ErrorAction SilentlyContinue; if($p){$p.CloseMainWindow() | Out-Null}"],{windowsHide:true,timeout:8000});
 if(closing.error)console.error(closing.error.message);for(let i=0;i<80&&child.exitCode===null;i++) await nap(125);
 if(child.exitCode===null)throw Error('Window did not close gracefully');
}
async function capture(name){
 const pic=await call('Page.captureScreenshot',{format:'png'});
 writeFileSync(path.join(out,name+'.png'),Buffer.from(pic.data,'base64'));
}
const visible=id=>ev('!document.getElementById('+JSON.stringify(id)+').hidden');
const click=id=>ev('document.getElementById('+JSON.stringify(id)+').click()');
const text=id=>ev('document.getElementById('+JSON.stringify(id)+').textContent');
const enter=value=>ev('document.querySelector("#goal").value='+JSON.stringify(value));
const fixture=mkdtempSync(path.join(tmpdir(),'Pi060-synthetic-'));
const repo=path.join(fixture,'fixture'), key='fake-pi060-test-not-a-secret';
mkdirSync(repo);
function git(dir,...args){
 const out=spawnSync('git',['-C',dir,...args],{windowsHide:true,encoding:'utf8'});
 assert.equal(out.status,0,out.stderr||out.error?.message);return out.stdout;
}
git(repo,'init','-q','--template=');
writeFileSync(path.join(repo,'README.md'),'Baseline\n');
writeFileSync(path.join(repo,'.env'),'Secret fixture, not eligible\n');

const site=path.join(repo,'site');mkdirSync(site);
writeFileSync(path.join(site,'index.html'), '<!doctype html><link rel="stylesheet" href="site.css"><style>footer{opacity:.7}</style><main><p class="name">FIELD NOTES</p><h1>把日常，<br>留在手边。</h1><p class="desc">一个轻量的本地笔记项目。</p><div class="note"><strong>十二月读书摘录</strong><p>记录有意思的句子和灵感。</p></div><footer>本机工作副本</footer></main><script>document.body.textContent="SCRIPT RAN"</script><img src="http://127.0.0.1:'+16653+'/blocked"><a href="https://example.invalid/never" hidden>Blocked link</a>');
writeFileSync(path.join(site,'site.css'), ':root{color-scheme:light}body{margin:0;background:rgb(244,240,231);font:15px/1.65 Georgia,"Microsoft YaHei UI",serif;color:#182723}main{max-width:530px;padding:35px;margin:auto}.name{color:#3e6658;letter-spacing:.24em;font-size:11px;font-weight:bold}h1{font-size:44px;line-height:1.13;margin:15px 0}p{margin:5px 0}.desc{color:#52625a}.note{margin:25px 0 11px;padding:14px 17px;border:1px solid #a5b6ab;border-radius:8px;background:#e5ebe2}.note p{font-size:13px}footer{font-size:11px;color:#526259}');
writeFileSync(path.join(site,'about.html'), '<h1>关于 FIELD NOTES</h1><p>离线记事。</p>');
git(repo,'add','--','README.md','.env','site');
git(repo,'-c','user.name=Fixture','-c','user.email=test@local','commit','-qm','baseline');
writeFileSync(path.join(repo,'README.md'),'Uncommitted user text\n');
let requests=0,probes=0,workers=0,skillRequests=0,recorded=false;
const mock=serveHTTP(async(req,res)=>{
 try{
  const blocks=[];for await(const block of req)blocks.push(block);const raw=Buffer.concat(blocks).toString('utf8');
  const body=JSON.parse(raw);
  assert.equal(req.url,'/v1/chat/completions');assert.equal(req.headers.authorization,'Bearer '+key);
  if(!body.stream){probes++;assert.deepEqual(body.messages,[{role:'user',content:'Reply briefly with OK.'}]);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'OK'}}]}));return;}
  const taskWords=body.messages.map(x=>typeof x.content==='string'?x.content:Array.isArray(x.content)?x.content.map(y=>y.text||'').join(' '):'').join(' ');
  if(taskWords.includes('检查本项目的验收入口')||taskWords.includes('识别基线来自哪里')){
    assert.deepEqual(body.tools.map(x=>x.function?.name).sort(),['list_project','read_text']);
    skillRequests++;
    const answer=taskWords.includes('检查本项目的验收入口')?
      JSON.stringify({objective:'检查项目启动时的默认页面',prerequisites:['使用工作副本'],steps:[{action:'打开 site/index.html',expected:'页面显示 FIELD NOTES',evidence:'保留首屏截图'}],cleanup:['只关闭预览所用的窗口']}):
      '证据：README.md 有 Baseline。未运行项目，不能确认实际渲染。';
    const frame=(delta,finish_reason)=>JSON.stringify({id:'skill',object:'chat.completion.chunk',created:1,model:'pi060-qa',choices:[{index:0,delta,finish_reason}]});
    res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+frame({role:'assistant',content:answer},null)+'\n\ndata: '+frame({},'stop')+'\n\ndata: [DONE]\n\n');return;
  }
  if(!body.tools.some(x=>x.function?.name==='save_text')){
    workers++;assert.deepEqual(body.tools.map(x=>x.function?.name).sort(),['list_project','read_text']);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(delta,finish_reason)=>JSON.stringify({id:'worker',object:'chat.completion.chunk',created:1,model:'pi060-qa',choices:[{index:0,delta,finish_reason}]});
    res.end('data: '+frame({role:'assistant',content:'README.md 中已有基线。建议只增加一条验收说明。'},null)+'\n\ndata: '+frame({},'stop')+'\n\ndata: [DONE]\n\n');
    return;
  }
  requests++;
  assert.doesNotMatch(raw,/Secret fixture|Uncommitted user text/);
  if(requests===1)await nap(1350);
  if(requests===2){res.writeHead(429,{'content-type':'application/json'});res.end('{"error":{"message":"rate limit"}}');return;}
  const delta=requests===1?{role:'assistant',tool_calls:[{index:0,id:'qa_write',type:'function',function:{name:'save_text',arguments:JSON.stringify({path:'README.md',text:'Baseline\nPatch QA evidence\n'})}}]}:{role:'assistant',content:'已在工作副本里补充一条验收说明。请查看 README.md 的变更。'};
  const packet=(delta,finish_reason)=>JSON.stringify({id:'chatcmpl-fixture',object:'chat.completion.chunk',created:1,model:'pi060-qa',choices:[{index:0,delta,finish_reason}]});
  res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+packet(delta,null)+'\n\ndata: '+packet({},requests===1?'tool_calls':'stop')+'\n\ndata: [DONE]\n\n');
 }catch(e){console.error('Mock failed',e.message);res.writeHead(500);res.end();}
});
const value=(id,v)=>ev('(()=>{const e=document.getElementById('+JSON.stringify(id)+');e.value='+JSON.stringify(v)+';e.dispatchEvent(new Event("input",{bubbles:true}));})()');
try{
 await new Promise(r=>mock.listen(0,'127.0.0.1',r));
 await start();
 assert.equal(await visible('evidence'),false);
 assert.equal(await visible('liveOptions'),false);
 assert.ok(await visible('modelShortcut'));
 await capture('Pi-0.6-01-Home');
 // 用真实签名验证及启动桥接检测 HEX，不打开麦克风；插入文字使用固定夹具。
 await click('hexVoice');
 await until(async()=> (await text('voiceHint')).includes('快捷键')&& !(await text('voiceHint')).includes('无法'),'Native Hex bridge did not make voice input ready');
 assert.equal(await ev('document.activeElement.id'),'goal');
 await capture('Pi-0.6-Voice');
 assert.equal(await ev('document.querySelector("#goal").value'),'');
 assert.equal(await ev('document.execCommand("insertText",false,"语音转录夹具")'),true);
 assert.equal(await ev('document.querySelector("#goal").value'),'语音转录夹具');
 assert.equal(requests,0);await value('goal','');

 await click('pluginsOpen');
 assert.ok(await ev('document.querySelector("#pluginsDialog").open'));
 assert.ok(await ev('document.querySelector("#swarmEnable").checked'));
 await capture('Pi-0.6-Plugins');
 await click('swarmEnable');
 await until(async()=> await visible('swarmToggle')===false,'Plugin disable missing');
 await click('swarmEnable');
 await until(async()=> await visible('swarmToggle')===true,'Plugin enable missing');
 await click('pluginsClose');
 await click('schedulesOpen');
 assert.ok(await visible('scheduleEmpty'));await click('schedulesClose');

 await click('settings');await click('modelTab');
 await value('baseURL','http://127.0.0.1:'+mock.address().port+'/v1');
 await value('model','pi060-qa');await value('apiKey',key);
 await click('probeSettings');
 await until(async()=> (await text('settingsNotice')).includes('接口已返回'),'Probe result missing');
 await click('rememberKey');
 await click('saveSettings');
 await until(async()=> !(await ev("document.querySelector('#settingsDialog').open")),'Configure did not close');
 recorded=true;
 assert.equal(await ev("document.querySelector('#connectionDot').classList.contains('configured')"),true);
 await close();await start();
 assert.equal(await ev("document.querySelector('#connectionDot').classList.contains('configured')"),true);
 await click('projectToggle');
 await value('repo',repo);await value('goal','仅在副本里增加一条补丁验收说明');
 assert.equal(await ev("document.querySelector('#start').disabled"),true);
 await click('inspectProject');
 await until(async()=>await visible('projectPreview'),'Project scope missing');
 assert.match(await text('previewFiles'),/README\.md.*index\.html/);
 assert.equal(requests,0);
 assert.equal(await ev("document.querySelector('#start').disabled"),true);
 await click('allowSource');
 await click('scheduleFromTask');
 assert.ok(await ev('document.querySelector("#schedulesDialog").open'));
 await click('scheduleApprove');
 await ev('document.querySelector("#scheduleForm").requestSubmit()');
 await until(async()=> (await text('scheduleRows')).includes('补丁验收说明'),'Schedule was not created');
 assert.equal(requests,0);assert.equal(workers,0);
 await capture('Pi-0.6-Schedules');
 await ev('document.querySelector("#scheduleRows button").click()');
 await until(async()=>await visible('scheduleEmpty'),'Schedule was not removed');
 await click('schedulesClose');
 await value('goal','仅在副本里增加一条补丁验收说明');
 await click('projectToggle');
 await click('inspectProject');
 await until(async()=>await visible('projectPreview'),'Project scope missing on second preflight');
 await click('allowSource');
 await click('swarmToggle');

 await click('start');
 await until(async()=> (await text('phase')).includes('执行中'),'Running not visible');
 await capture('Pi-0.6-02-Running');
 await until(async()=> (await text('phase')).includes('暂停'),'Limit pause not visible');
 assert.equal(requests,2);
 assert.equal(workers,3);
 await click('viewSwarm');
 await until(async()=> (await text('swarmRows')).includes('已返回'),'Swarm results missing');
 
 await click('closeReview');

 assert.match(await text('timeline'),/限流/);
 await close();await start();
 assert.equal(await ev("document.querySelector('#connectionDot').classList.contains('configured')"),true);
 await click('resume');
 await until(async()=> (await text('phase')).includes('待审阅'),'Resume did not reach review');
 assert.equal(requests,3);assert.equal(probes,1);
 assert.ok(await ev('document.querySelector("#i-swarm")!==null && document.querySelector("#i-plugin")!==null && document.querySelector("#i-clock")!==null'));
 await click('viewSwarm');await capture('Pi-0.6-Swarm');await click('closeReview');

 assert.equal(await visible('evidence'),false);
 assert.match(await text('taskResult'),/工作副本/);
 assert.match(await text('changeLabel'),/1 个改动文件/);
 await capture('Pi-0.6-03-Result');
 await click('viewChanges');
 await until(async()=>await visible('diffFile'),'Diff file not visible');
 await capture('Pi-0.6-04-Changes');
 await until(async()=>await visible('previewTab'),'Preview tab missing for HTML task');
 await click('previewTab');
 await until(async()=>await visible('previewFrame'),'Preview frame not visible');
 async function findFrame(){
  const tree=(await call('Page.getFrameTree')).frameTree;
  return tree.childFrames?.find(x=>x.frame.url==='about:srcdoc')?.frame?.id;
 }
 const frame=await until(findFrame,'srcdoc not loaded');
 const {executionContextId}=await call('Page.createIsolatedWorld',{frameId:frame,worldName:'previewQa'});
 const check=await call('Runtime.evaluate',{contextId:executionContextId,returnByValue:true,expression:'[document.querySelector("h1")?.textContent, getComputedStyle(document.body).backgroundColor, !!document.querySelector("script, img[src], a[href]"), getComputedStyle(document.querySelector("footer")).opacity]'});
 assert.deepEqual(check.result.value,['把日常，留在手边。','rgb(244, 240, 231)',false,'0.7']);
 assert.equal(await ev('document.querySelector("#previewFrame").getAttribute("sandbox")'),'');
 let forbidden=false;try{await ev('bridge("preview_page",{path:"../.env"})')}catch{forbidden=true}
 assert.ok(forbidden);
 await capture('Pi-0.6-05-Preview');
 await call('Emulation.setDeviceMetricsOverride',{width:835,height:690,deviceScaleFactor:1,mobile:false});
 await click('changesTab');
 assert.equal(await ev('document.querySelector(".content").inert'),true);
 await capture('Pi-0.6-06-Narrow');
 await click('closeReview');
 assert.equal(await ev('document.querySelector(".content").inert'),false);
 await call('Emulation.clearDeviceMetricsOverride');
 await click('viewChanges');
 await click('exportPatch');
 await until(async()=>await visible('exportResult'),'Patch export missing');
 const filename=await text('exportPath');
 assert.match(readFileSync(filename,'utf8'),/Patch QA evidence/);
 const target=path.join(fixture,'apply');mkdirSync(target);git(target,'init','-q','--template=');
 writeFileSync(path.join(target,'README.md'),'Baseline\n');
 git(target,'apply','--check',filename);git(target,'apply',filename);
 assert.equal(readFileSync(path.join(target,'README.md'),'utf8').replace(/\r\n/g,'\n'),'Baseline\nPatch QA evidence\n');
 assert.equal(readFileSync(path.join(repo,'README.md'),'utf8'),'Uncommitted user text\n');
 await click('closeReview');
 async function runSkill(id,goal){
   await click('newTask');await value('goal',goal);
   await click('projectToggle');
   await value('repo',repo);await click('inspectProject');
   await until(async()=>await visible('projectPreview'),'Skill preflight missing');
   await click('allowSource');
   await ev('document.querySelector("#skillMenu").open=true');
   await click(id);await click('start');
    await until(async()=>await ev('!document.querySelector("#task").hidden')&&(await text('taskGoal'))===goal&&(await visible('taskResult'))&&(await text('phase'))==='已完成','Skill did not finish');
    assert.equal(await text('taskMode'),id==='skillPickVerification'?'项目验收':'只读调查');
 }
 await runSkill('skillPickInvestigation','识别基线来自哪里');
 assert.match(await text('taskResult'),/README.md/);
 assert.equal(await visible('resultCard'),false);
 await capture('Pi-0.6-Investigation');
 await runSkill('skillPickVerification','检查本项目的验收入口');
 await until(()=>visible('recipeResult'),'Recipe never appeared');
 assert.match(await text('recipeBody'),/FIELD NOTES/);
 await click('recipeExport');
 await until(async()=>await visible('recipeSaved'),'Recipe export missing');
 assert.match(readFileSync(await text('recipePath'),'utf8'),/未执行.*未验证/);
 await capture('Pi-0.6-Verification');
 assert.equal(readFileSync(path.join(repo,'README.md'),'utf8'),'Uncommitted user text\n');
 await click('settings'); await click('modelTab');
 await click('forgetKey');
 await until(async()=> (await text('settingsNotice')).includes('已清除'),'Credential removal not confirmed');
 recorded=false;
 await close();await start();
 assert.equal(await ev("document.querySelector('#connectionDot').classList.contains('configured')"),false);
 assert.equal(skillRequests,2);
 console.log('PASS skills, Windows Hex voice launch, focused draft-only text insertion; PASS native UI: clean startup, running, result, narrow panel, isolated static HTML/CSS preview; PASS native: provider test, Windows credential store/restart/remove, scope approval, 429/restart/resume, real applicable Git patch, original files intact');
}catch(e){console.error('QA:',e.stack);process.exitCode=1;}finally{
 try{
  if(recorded&&ws){await click('settings');await click('modelTab');await click('forgetKey');await until(async()=> (await text('settingsNotice')).includes('已清除'),'Cleanup credential not confirmed');}
  await close();
 }catch(e){console.error('Cleanup:',e.message);process.exitCode=1;}
 finally{if(child?.exitCode===null)child.kill();await new Promise(r=>mock.close(r));}
}