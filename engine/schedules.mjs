import {randomUUID} from 'node:crypto';

const MINUTE=60_000, DAY=24*60*MINUTE, MAX_FIRST=366*DAY;
export const SCHEDULE_GRACE_MS=15_000;
export const DAILY_MAX_SLOTS=30;
const statusNames=new Set(['started','completed','failed','blocked','paused','cancelled','skipped_busy','blocked_provider','missed','claimed']);

function localDate(at,delta,h,m,s,ms) {
 const t=new Date(at);
 t.setDate(t.getDate()+delta);
 t.setHours(h,m,s,ms);
 return +t;
}
function anchor(at) {
 const d=new Date(at);
 return [d.getHours(),d.getMinutes(),d.getSeconds(),d.getMilliseconds()];
}
function nextDaily(schedule,now) {
 const slot=schedule.dueAt, clock=schedule.localClock || anchor(slot);
 const from=new Date(slot), to=new Date(now);
 const civil=(d)=>Date.UTC(d.getFullYear(),d.getMonth(),d.getDate());
 const distance=Math.max(1,Math.round((civil(to)-civil(from))/DAY));
 let next=localDate(slot,distance,...clock);
 if(next<=now)next=localDate(slot,distance+1,...clock);
 return next;
}

// 定时只绑定用户确认过的项目快照和供应商；模块不会存密钥或运行任务。
export function createSchedule(input,{livePlan,providerId,now=Date.now()}={}) {
 if(!input||typeof input!=='object')throw Error('定时任务格式无效。');
 const goal=typeof input.goal==='string'?input.goal.trim():'';
 const title=typeof input.title==='string'?input.title.trim():'';
 const dueAt=input.dueAt, repeat=input.repeat, mode=input.mode;
 if(!goal||goal.length>3000)throw Error('请输入 1–3000 字的任务目标。');
 if(!Number.isSafeInteger(dueAt)||dueAt<=now||dueAt>now+MAX_FIRST||!Number.isFinite(+new Date(dueAt)))throw Error('请选择未来一年内的执行时间。');
 if(repeat!=='once'&&repeat!=='daily')throw Error('请选择仅一次或每天。');
 if(mode!=='live'&&mode!=='demo')throw Error('定时任务模式无效。');
 let source=null;
 if(mode==='live') {
  if(input.allowSource!==true||!providerId||typeof providerId!=='string'||!livePlan||typeof livePlan.repo!=='string'||!livePlan.repo||!/^[0-9a-f]{40,64}$/.test(livePlan.head))throw Error('先确认项目读取范围和执行模型。');
  source={repo:livePlan.repo,head:livePlan.head,...(typeof livePlan.digest==='string'?{digest:livePlan.digest}:{})};
 }
 const localClock=anchor(dueAt),endsAt=repeat==='daily'?localDate(dueAt,DAILY_MAX_SLOTS-1,...localClock):dueAt;
 return {id:randomUUID(),title:(title||goal.split(/\r?\n/,1)[0]).slice(0,80),goal,dueAt,repeat,mode,
  enabled:true,source,providerId:mode==='live'?providerId:null,lastRun:null,localClock,endsAt};
}

// 先持久化返回的新状态，再启动 due。引擎关闭期间错过的时间绝不补跑。
export function takeDue(schedules,now,{busy=false,providerId=null,startedAt=null}={}) {
 const candidates=schedules.filter(x=>x.enabled&&Number.isSafeInteger(x.dueAt)&&x.dueAt<=now)
  .sort((a,b)=>a.dueAt-b.dueAt||a.id.localeCompare(b.id));
 if(!candidates.length)return {schedules,due:null};
 const updates=new Map();
 let due=null;
 for(const schedule of candidates){
  const scheduledFor=schedule.dueAt;
  let status='claimed';
  if((Number.isFinite(startedAt)&&scheduledFor<=startedAt)||now-scheduledFor>SCHEDULE_GRACE_MS)status='missed';
  else if(busy||due)status='skipped_busy';
  else if(schedule.mode==='live'&&(!providerId||providerId!==schedule.providerId))status='blocked_provider';
  else due=schedule;
  const next=schedule.repeat==='daily'?nextDaily(schedule,now):null;
  const enabled=next!==null&&(!Number.isFinite(schedule.endsAt)||next<=schedule.endsAt);
  updates.set(schedule.id,{...schedule,enabled,dueAt:enabled?next:scheduledFor,lastRun:{status,at:now,scheduledFor}});
 }
 return {schedules:schedules.map(s=>updates.get(s.id)||s),due};
}

export function recordScheduleResult(schedules,id,{status,at=Date.now(),detail,scheduledFor}={}) {
 if(!statusNames.has(status))throw Error('定时结果状态无效。');
 return schedules.map(schedule=>{
  if(schedule.id!==id||(Number.isFinite(scheduledFor)&&schedule.lastRun?.scheduledFor!==scheduledFor))return schedule;
  return {...schedule,lastRun:{...schedule.lastRun,status,at,...(typeof detail==='string'&&detail?{detail:detail.slice(0,350)}:{})}};
 });
}
