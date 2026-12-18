
"use strict";
let useSwarm=false;
window.scheduleDraftPending=false;
const scheduleTime=new Intl.DateTimeFormat("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
const scheduleStatuses={claimed:"正在启动",started:"执行中",completed:"待审阅",failed:"暂停",blocked:"未执行",blocked_provider:"原模型不可用",missed:"已错过",skipped_busy:"工作台忙",expired:"到期"};
const swarmStatuses={queued:"排队",running:"分析中",done:"已返回",failed:"未完成",cancelled:"已停止"};
function toggleSwarm(on){
 useSwarm=on===true;
 $("swarmToggle").setAttribute("aria-pressed",String(useSwarm));
}
window.addEventListener('task-composer-reset',()=>{window.scheduleDraftPending=false;toggleSwarm(false);});
function updateExtras(){
 const pending=window.scheduleDraftPending;
 $('start').setAttribute('aria-label',pending?'设置定时任务':'开始任务');
 $('start').title=pending?'设置定时任务':$('start').title;
 $('start').querySelector('use').setAttribute('href',pending?'#i-clock':'#i-send');
 if(draft||!state.task)$('crumbPage').textContent=pending?'新建定时任务':'新建任务';
 const t=state.task, info=Array.isArray(t?.swarm)?t.swarm:null;
 const swarmAvailable=!!(info&&(info.length||t.phase==="running"));
 $("swarmTab").hidden=!swarmAvailable;
 $("viewSwarm").hidden=!swarmAvailable;
 $("swarmCount").textContent=info?.length?"子代理 · "+info.filter(x=>!["queued","running"].includes(x.status)).length+"/"+info.length:"子代理";
 $("swarmToggle").hidden=mode!=="live"||!state.plugins?.swarm;
 $("swarmToggle").disabled=!!(busy||t?.phase==="running"||window.scheduleDraftPending);
 if(!state.plugins?.swarm||mode!=="live")toggleSwarm(false);
 $("swarmEnable").checked=!!state.plugins?.swarm;
 if(panel==="swarm"&&!swarmAvailable&&!$("evidence").hidden)selectPanel("changes");
 if(panel==="swarm"&&!$("evidence").hidden)drawSwarm(info);
 if($("schedulesDialog").open&&!$("scheduleListActions").hidden)drawSchedules();
 $("scheduleFromTask").hidden=mode!=="live"||typeof selectedSkill==="string"&&!!selectedSkill;
 if(typeof updateSkills==="function")updateSkills();
}
let swarmMarker="";
function drawSwarm(items){
 const f=items||[];
 const marker=JSON.stringify(f);if(marker===swarmMarker)return;swarmMarker=marker;
 const rows=f.map(item=>{
  const row=document.createElement("article"),title=document.createElement("strong"),tag=document.createElement("span");
  row.className="swarm-row";title.textContent=item.label;tag.className="swarm-status";tag.dataset.status=item.status;
  tag.textContent=swarmStatuses[item.status]||"未知";row.append(title,tag);
  if(item.note){const p=document.createElement("p");p.textContent=item.note;row.append(p);}
  return row;
 });
 if(!rows.length){const p=document.createElement("p");p.textContent="正在分配任务…";rows.push(p);}
 $("swarmRows").replaceChildren(...rows);
}
$("swarmToggle").addEventListener("click",()=>toggleSwarm(!useSwarm));
$("review").addEventListener("click",()=>{if(!$("evidence").hidden&&panel==="swarm")$("swarmTab").focus()});
$("viewSwarm").addEventListener("click",()=>{review(true,"swarm");$("swarmTab").focus()});
$("pluginsOpen").addEventListener("click",()=>{message("pluginNotice","");updateExtras();$("pluginsDialog").showModal()});
$("pluginsClose").addEventListener("click",()=>$("pluginsDialog").close());
$("swarmEnable").addEventListener("change",async()=>{
 const checkbox=$("swarmEnable");checkbox.disabled=true;message("pluginNotice","");
 try{sync(await bridge("plugin_config",{name:"swarm",enabled:checkbox.checked}));}
 catch(e){message("pluginNotice",describeError(e));checkbox.checked=!!state.plugins?.swarm;}
 finally{checkbox.disabled=false;}
});
let scheduleMarker='';
function drawSchedules(){
 const list=state.schedules||[],marker=JSON.stringify(list);
 $('scheduleEmpty').hidden=Boolean(list.length);
 if(marker===scheduleMarker)return;
 scheduleMarker=marker;
 const rows=list.map(s=>{
  const item=document.createElement("article"),title=document.createElement("strong"),meta=document.createElement("p"),remove=document.createElement("button");
  item.className="schedule-row";title.textContent=s.title;title.title=s.goal;
  const next=s.enabled?"下次 "+scheduleTime.format(s.dueAt):"已停用";
  const last=s.lastRun?.status ? " · "+(scheduleStatuses[s.lastRun.status]||"已记录") : "";
  meta.textContent=(s.repeat==="daily"?"每天":"仅一次")+" · "+next+last;
  meta.title=s.lastRun?.detail||"";
  remove.type="button";remove.className="secondary mini";remove.textContent="移除";
  remove.addEventListener("click",async()=>{
   remove.disabled=true;
   try{sync(await bridge("schedule_remove",{id:s.id}));}
   catch(e){message("scheduleNotice",describeError(e));}
   finally{remove.disabled=false;}
  });
  item.append(title,meta,remove);return item;
 });
 $("scheduleRows").replaceChildren(...rows);
 $("scheduleEmpty").hidden=Boolean(rows.length);
}
function showScheduleList(){
 $("scheduleForm").hidden=true;$("scheduleRows").hidden=false;$("scheduleListActions").hidden=false;
 message("scheduleNotice","");drawSchedules();
}
function openScheduleForm(){
 const goal=$("goal").value.trim();
 if(!goal||!project||!$("allowSource").checked||!state.configured||mode!=="live"){
  window.scheduleDraftPending=true;$("modeMenu").open=false;
  if(!goal)$("goal").focus();
  else if(!state.configured)$("modelShortcut").click();
  else{toggleProject(true);$("repo").focus();}
  message("notice","定时任务：先填写目标、连接模型并确认项目范围。");
  controls();return;
 }
 $("scheduleRows").hidden=true;
 $("scheduleEmpty").hidden=true;
 $("scheduleListActions").hidden=true;
 $("scheduleForm").hidden=false;
 $("scheduleApprove").checked=false;
 $("scheduleSummary").textContent=[project.repo.split(/[\\/]/).at(-1),state.connection.model,project.head.slice(0,8)].join(" · ");
 const now=new Date(Date.now()+300000);now.setSeconds(0,0);
 now.setTime(now.getTime()-now.getTimezoneOffset()*60000);
 $("scheduleWhen").value=now.toISOString().slice(0,16);
 $("scheduleRepeat").value="once";message("scheduleNotice","");
 if(!$("schedulesDialog").open)$("schedulesDialog").showModal();
}
function launchScheduleDraft(){
 if(typeof changeSkill==="function")changeSkill("");
 window.scheduleDraftPending=true;setMode("live");toggleSwarm(false);setView(true,true);message("notice","");
 $("start").title="设置定时任务";
 $("start").setAttribute("aria-label","设置定时任务");
 controls();
}
$("schedulesOpen").addEventListener("click",()=>{showScheduleList();$("schedulesDialog").showModal()});
$("schedulesClose").addEventListener("click",()=>$("schedulesDialog").close());
$("scheduleDraft").addEventListener("click",()=>{$("schedulesDialog").close();launchScheduleDraft()});
$("scheduleFromTask").addEventListener("click",()=>{launchScheduleDraft();openScheduleForm()});
$("scheduleForm").addEventListener("submit",async event=>{
 event.preventDefault();
 if(!project||!$("allowSource").checked||!state.configured||!$("scheduleApprove").checked)return;
 const dueAt=new Date($("scheduleWhen").value).getTime();
 if(!Number.isFinite(dueAt)||dueAt<=Date.now()){message("scheduleNotice","请选择将来的时间。");return;}
 $("scheduleCreate").disabled=true;
 try{
  const goal=$("goal").value.trim();
  const reply=await bridge("schedule_create",{goal,planId:project.id,providerId:state.connection.id,allowSource:true,approveSchedule:true,dueAt,repeat:$("scheduleRepeat").value});
  sync(reply);window.scheduleDraftPending=false;
  $("goal").value="";clearProject();toggleProject(false);controls();showScheduleList();
 }catch(e){message("scheduleNotice",describeError(e));}
 finally{$("scheduleCreate").disabled=false;}
});
updateExtras();
