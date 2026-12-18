import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
const engine=path.resolve(process.argv[2]);
const state=mkdtempSync(path.join(tmpdir(),'pi-history-test-'));
const stateFile=path.join(state,'state.json');
const legacy={id:'legacy-001',title:'迁移前任务',mode:'demo',goal:'旧目标',workspace:path.join(state,'workspaces','legacy-001'),phase:'paused',events:[{kind:'warning',text:'旧记录'}],diff:'',test:null};
mkdirSync(legacy.workspace,{recursive:true});
writeFileSync(path.join(legacy.workspace,'README.md'),'# legacy fixture');
writeFileSync(stateFile,JSON.stringify({task:legacy,settings:null}));
let cp, seq=0;
function start(){cp=spawn(process.execPath,[engine,'--state',state],{stdio:['pipe','pipe','inherit'],windowsHide:true});}
function req(action,payload={}){return new Promise((resolve,reject)=>{
 const id=++seq, reader=createInterface({input:cp.stdout});
 const timeout=setTimeout(()=>{reader.close();reject(Error('Timeout '+action));},8000);
 reader.on('line',line=>{const r=JSON.parse(line);if(r.id!==id)return;clearTimeout(timeout);reader.close();r.error?reject(Error(r.error)):resolve(r.result)});
 cp.stdin.write(JSON.stringify({id,action,payload})+'\n');
});}
async function stop(){if(!cp||cp.exitCode!==null)return;await new Promise(r=>{cp.once('exit',r);cp.stdin.end()});}
try{
 start();let a=await req('status');assert.deepEqual(a.task,legacy);
 await req('start',{goal:'第二个任务',mode:'demo'});
 await assert.rejects(req('select_task',{id:legacy.id}),/正在运行/);
 for(let i=0;i<50;i++){a=await req('status');if(a.task.phase==='review')break;await new Promise(r=>setTimeout(r,35));}
 assert.equal(a.task.phase,'review');assert.equal(a.tasks.length,2);
 await req('test');const newer=a.task.id;
 await stop(); start();
 a=await req('select_task',{id:legacy.id});assert.deepEqual(a.task,legacy);
 assert.equal(readFileSync(path.join(legacy.workspace,'README.md'),'utf8'),'# legacy fixture');
 await assert.rejects(req('select_task',{id:'not-found'}),/不存在/);
 a=await req('select_task',{id:newer});assert.equal(a.task.test.status,'passed');assert.match(a.task.diff,/回归断言/);
 assert.equal(a.tasks.length,2);
 const persisted=JSON.parse(readFileSync(stateFile,'utf8'));assert.equal(persisted.history.length,1);assert.deepEqual(persisted.history[0],legacy);
 console.log('PASS migration from 0.1, running guard, history, reselect after restart, original workspace untouched');
}finally{await stop();rmSync(state,{recursive:true,force:true});}