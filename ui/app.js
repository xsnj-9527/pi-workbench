"use strict";

const $ = id => document.getElementById(id);
const phaseLabels = {running:"执行中", paused:"已暂停", review:"待审阅", reviewed:"已审阅"};
const empty = {task:null, configured:false};
let state = empty, mode = "live", busy = false, settingsBusy = false;
let ready = false, reading = false, pollingError = false, paintedTask = "", paintedList = "";
let draft = false, layoutTask = null, selectedFile = 0, files = [], wrapDiff = true, reviewWidth = 46;
let panel="changes", pages=[], pageKey="", displayToken=0;
let project = null, projectBusy = false, exportBusy = false, exportedFor = null, optionMarker = "";
const diagnose = {
  passed:"接口已返回有效回复。本测试未验证工具调用。",
  auth:"接口拒绝鉴权：检查密钥和该模型的调用权限。",
  model:"该模型不存在或未开放：核对供应商提供的模型 ID。",
  endpoint:"没有找到兼容的 Chat Completions 接口：核对 API 基础地址。",
  throttled:"接口返回限流：稍后手动重试。没有自动重试。",
  quota:"接口返回额度或账单错误：检查该供应商账户。",
  service:"供应商服务异常：稍后再试。",
  request:"接口拒绝了测试参数：请检查是否支持 Chat Completions。",
  unsupported:"接口返回的内容不是可识别的 Chat Completions 回复。",
  timeout:"连接测试超时：检查网络与 API 地址。",
  network:"连接失败或接口要求跳转：请核对 API 地址、代理和网络。"
};
const clock = new Intl.DateTimeFormat("zh-CN", {hour:"2-digit", minute:"2-digit", hour12:false});
function setView(isDraft, focus = false) {
  draft = isDraft;
  if (draft) review(false);
  paint();
  if(!draft&&state.task?.mode==="live")void discoverPreview(state.task);
  if (focus) $(draft ? "goal" : "taskGoal").focus();
}
function taskList() {
  const list = state.tasks || (state.task ? [state.task] : []);
  const marker = JSON.stringify([list,state.task?.id,draft,busy || state.task?.phase === "running"]);
  if (marker === paintedList) return;
  paintedList = marker;
  const target = $("taskList"), focused = target.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  const scroll = target.scrollTop;
  const rows = list.map(t => {
    const button = document.createElement("button"), name = document.createElement("span"), label = document.createElement("span");
    button.type = "button"; button.className = "task-link"; button.dataset.id = t.id;
    button.disabled = (busy || state.task?.phase === "running") && t.id !== state.task?.id;
    if (t.id === state.task?.id && !draft) button.setAttribute("aria-current","page");
    name.textContent = t.title; name.title = t.title; name.className = "task-link-title";
    label.className = "task-link-meta"; label.dataset.phase = t.phase;
    label.title=phaseLabels[t.phase] || t.phase;label.setAttribute("aria-label",label.title);
    button.append(name,label);
    button.addEventListener("click", async () => {
      if (t.id === state.task?.id) { setView(false,true); return; }
      if (await run("select_task",{id:t.id})) setView(false,true);
    });
    return button;
  });
  target.replaceChildren(...rows); target.scrollTop = scroll;
  if (focused) rows.find(x=>x.dataset.id===focused)?.focus({preventScroll:true});
  $("noTasks").hidden = !!list.length;
}
function splitPatch(task) {
  const patch = typeof task?.diff === "string" ? task.diff : task?.diff?.patch;
  if (!patch?.trim()) return [];
  const labels = part => part.split("\n").find(line=>line.startsWith("+++ "))?.slice(4).split("\t")[0].replace(/^b\//,"");
  return patch.split(/^diff --git /m).filter(part=>part.trim()).map((part,i) => ({
    name:labels(part) === "/dev/null" ? part.split("\n").find(line=>line.startsWith("--- "))?.slice(6).split("\t")[0] || "已删除文件" : labels(part) || part.split("\n")[0].split(" b/").at(-1) || "改动 " + (i+1),
    lines:part.trimEnd().split("\n")
  }));
}

function message(id, words) {
  $(id).textContent = String(words || "");
  $(id).hidden = !words;
}

function describeError(error) {
  let words = typeof error === "string" ? error : error && typeof error.message === "string" ? error.message : "无法完成此操作。";
  const key = $("apiKey").value;
  if (key) words = words.split(key).join("[已隐藏]");
  return words.replace(/Bearer\s+[^\s"'<>]+/gi, "Bearer [已隐藏]")
    .replace(/\b(?:sk|oc_sk)-[a-z0-9_\-]{6,}\b/gi, "[已隐藏]")
    .slice(0, 1000);
}

async function bridge(action, payload = {}) {
  if (typeof window.__TAURI__?.core?.invoke !== "function") {
    throw new Error("本地引擎未连接，请从 Windows 桌面应用打开。");
  }
  let reply = await window.__TAURI__.core.invoke("bridge", {action, payload});
  if (typeof reply === "string") {
    try { reply = JSON.parse(reply); } catch { /* 文本响应由各调用方解释 */ }
  }
  if (reply?.error) throw new Error(String(reply.error));
  return reply?.data ?? reply;
}

function sync(reply, force = false) {
  if (reply && typeof reply === "object" && Object.hasOwn(reply, "task")) {
    if(state.connection?.id!==reply.connection?.id)$('allowSource').checked=false;
    state = reply;
    ready = true;
    pollingError = false;
    paint(force);
    return true;
  }
  return false;
}

async function refresh(force = false) {
  if (reading || (!force && (busy || settingsBusy))) return;
  reading = true;
  try {
    const reply = await bridge("status");
    const wasOffline = pollingError;
    if (!sync(reply)) throw new Error("本地引擎返回了无法识别的任务状态。");
    if (wasOffline) message("notice", "");
    pollingError = false;
  } catch (err) {
    if (!pollingError) message("notice", describeError(err));
    pollingError = true;
  } finally {
    reading = false;
    controls();
  }
}

function setMode(next) {
  if (busy || state.task?.phase === "running") return;
  mode = next;
  $("demoMode").setAttribute("aria-pressed", String(next === "demo"));
  $("liveMode").setAttribute("aria-pressed", String(next === "live"));
  $("demoOptions").hidden = next !== "demo";
  if(next==="demo")toggleProject(false);
  $("projectToggle").hidden=next!=="live";
  $("modelShortcut").hidden=next!=="live";
  $("modeMenu").open=false;
  $("repo").required = next === "live";
  controls();
}

function controls() {
  const task = state.task, phase = task?.phase;
  $("phase").dataset.phase = phase || "";
  $("phase").hidden=ready&&(draft||!phase);
  $("phase").textContent=!ready?(pollingError?"引擎未连接":"连接中"):((task?.skill&&phase==="review"?"已完成":phaseLabels[phase])||"");
  const active = busy || phase === "running";
  $("start").disabled = !ready || active || projectBusy || (mode === "live" && (!state.configured || !project || !$("allowSource").checked));
  $("pickProject").disabled = projectBusy || active;
  $("inspectProject").disabled = projectBusy || active || !$("repo").value.trim();
  $("exportPatch").hidden = !task?.diff || !["paused","review","reviewed"].includes(phase);
  $("exportPatch").disabled = active || exportBusy;
  $("exportResult").hidden = !task || task.id !== exportedFor;
  const recent = state.recentProjects || [], marker = JSON.stringify(recent);
  if(marker!==optionMarker){optionMarker=marker;$("recentProjects").replaceChildren(...recent.map(path=>new Option(path,path)));}
  $("start").title=mode==="live"&&$("start").disabled?"先选择项目、连接模型并确认读取范围":"开始任务 · Ctrl+Enter";
  $("demoMode").disabled = active;
  $("liveMode").disabled = active;
  $("resume").hidden = phase !== "paused";
  $("resume").disabled = active;
  $("test").hidden = !task || task.mode !== "demo" || phase !== "review";
  $("test").disabled = active;
  $("openWorkspace").hidden = !task?.workspace;
  $("openWorkspace").disabled = active;
  $("review").hidden=!task||draft||(!files.length&&!pages.length&&!Array.isArray(task.swarm));
  $("viewChanges").disabled=busy;
  $("diffCount").hidden=!files.length;
  $("diffCount").textContent=String(files.length);
  $("projectLabel").textContent=project?project.repo.split(/[\\/]/).at(-1):"选择项目";
  $("projectToggle").title=project?.repo||"选择项目";
  $("modelShortcut").textContent=state.configured?(state.connection?.model||"模型"):"连接模型";
  $("modelShortcut").title=$("modelShortcut").textContent;
  if(typeof updateExtras==="function")updateExtras();
  $("shareLabel").textContent=state.configured?"允许 "+(state.connection?.model||"当前模型")+" 读取清单内文本":"允许模型读取清单内文本";
  $("modelShortcut").hidden=mode!=="live";
  $("refreshDiff").disabled = active || !task;
  $("completeReview").hidden = phase !== "review";
  $("completeReview").disabled = active;
  $("newTask").disabled = active;
  taskList();
  $("connectionDot").classList.toggle("configured", !!state.configured);
  $("connectionDot").title = state.configured ? "模型已配置（当前应用会话）" : "模型未配置";
}

function lineText(host, value) {
  const p = document.createElement("p");
  p.textContent = value;
  host.append(p);
}

function paintEvidence(task) {

  files = splitPatch(task);
  selectedFile = Math.min(selectedFile, Math.max(0,files.length - 1));
  const picker = $("diffFile");
  const options = files.map((file,i) => new Option(file.name,String(i)));
  if (JSON.stringify([...picker.options].map(o=>o.text)) !== JSON.stringify(files.map(f=>f.name))) picker.replaceChildren(...options);
  picker.hidden = !files.length;
  picker.value = String(selectedFile);
  drawDiff();
}

function drawDiff() {
  const diffHost = $("diffEvidence"), entry = files[selectedFile];
  diffHost.replaceChildren();
  if (!entry) { lineText(diffHost,"暂无文件变更"); return; }
  const pre = document.createElement("pre");
  pre.className = "diff"; pre.classList.toggle("wrap",wrapDiff); pre.tabIndex = 0;
  pre.setAttribute("aria-label", "逐行代码差异：" + entry.name);
  let before = 0, after = 0, inHunk = false;
  for (const line of entry.lines.slice(0,1500)) {
    const row = document.createElement("span"), numbers = document.createElement("span"), words = document.createElement("span");
    row.className = "diff-row"; numbers.className = "line-numbers"; words.className = "code-line";
    numbers.setAttribute("aria-hidden","true"); words.textContent = line || " ";
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { before=Number(hunk[1]); after=Number(hunk[2]); inHunk=true; row.classList.add("hunk"); }
    else if(inHunk && line.startsWith("+")) { row.classList.add("plus"); numbers.textContent = "    " + String(after++).padStart(4); }
    else if(inHunk && line.startsWith("-")) { row.classList.add("minus"); numbers.textContent = String(before++).padEnd(4) + "    "; }
    else if(inHunk && line.startsWith(" ")) { numbers.textContent = String(before++).padEnd(4) + String(after++).padStart(4); }
    else { row.classList.add("diff-meta"); }
    row.append(numbers,words); pre.append(row);
  }
  diffHost.append(pre);
  if (entry.lines.length > 1500) lineText(diffHost,"此文件仅显示前 1,500 行。");
  const raw = typeof state.task?.diff === "string" ? state.task.diff : state.task?.diff?.patch;
  if(raw?.length >= 65000) lineText(diffHost,"差异已达到预览上限，完整结果请查看工作副本。");
}

function paint(force=false){
  const t=state.task, creating=draft||!t;
  $("body").classList.toggle("is-draft",creating);
  $("crumbPage").textContent=creating?"新建任务":t.title;
  $("crumbPage").title=creating?"":t.title;
  $("taskMode").hidden=creating||(t.mode!=="demo"&&!t.skill);
  $("intro").hidden=!creating;
  $("composer").hidden=!creating;
  $("task").hidden=creating;
  $("newTask").classList.toggle("selected",creating);
  $("newTask").setAttribute("aria-current",creating?"page":"false");
  if(layoutTask!==t?.id){
    layoutTask=t?.id; selectedFile=0; pages=[]; pageKey=""; invalidatePreview(); review(false);
    $("olderEvents").open=false;
  }
  const snapshot=JSON.stringify(t);
  if(force||snapshot!==paintedTask){
    paintedTask=snapshot;
    if(t){
      $("taskGoal").textContent=t.goal||t.title;
      const ev=Array.isArray(t.events)?t.events:[];
      const last=ev.at(-1);
      const result=["review","reviewed"].includes(t.phase)?ev.findLast(x=>x.kind==="change"||x.kind==="result")?.text:"";
      message("taskResult",result || (["review","reviewed"].includes(t.phase)?"任务已完成。":""));
      message("taskState",t.phase==="paused"?(last?.text||"任务已暂停"):"");
      files=splitPatch(t);
      const metrics=files.reduce((sum,f)=>{
        for(const line of f.lines){if(line.startsWith("+")&&!line.startsWith("+++ "))sum[0]++;if(line.startsWith("-")&&!line.startsWith("--- "))sum[1]++;}return sum;
      },[0,0]);
      $("changeLabel").textContent=files.length+" 个改动文件  ·  +"+metrics[0]+"  −"+metrics[1];
      $("viewChanges").hidden=!files.length;
      $("resultCard").hidden=!files.length&&!t.test;
      message("resultTest",t.test?.summary||"");
      $("eventCount").textContent="运行记录 · "+ev.length;
      $("olderEvents").hidden=!ev.length;
      message("taskSource",t.source?"提交 "+t.source.head.slice(0,12)+" · "+(t.providerModel||"配置模型"):"");
      if(typeof paintSkillTask==="function")paintSkillTask(t);
      $("timeline").replaceChildren(...ev.map(event=>{
        const li=document.createElement("li"), words=document.createElement("span");
        words.textContent=typeof event==="string"?event:event?.text||event?.message||"";
        li.append(words);
        if(Number.isFinite(event?.at)){
          const time=document.createElement("time");time.dateTime=new Date(event.at).toISOString();time.textContent=clock.format(event.at);li.append(time);
        }
        return li;
      }));
      if(!$("evidence").hidden&&panel==="changes")paintEvidence(t);
      if(!creating&&t.mode==="live")void discoverPreview(t);
    }
  }
  controls();
}
function invalidatePreview(){
  displayToken++;
  $("previewFrame").removeAttribute("srcdoc");
  $("previewFrame").hidden=true;
  message("previewError","");
}
function updatePages(result){
  const box=$("previewPage"), selected=box.value;
  pages=Array.isArray(result?.pages)?result.pages:[];
  box.replaceChildren(...pages.map(p=>new Option(p,p)));
  if(pages.includes(selected))box.value=selected;
  $("previewTab").hidden=!pages.length;
  if(!pages.length&&panel==="preview"){
    selectPanel("changes");
    if(!files.length)review(false);
  }
  controls();
}
async function discoverPreview(t,force=false){
  const key=t.id+":"+t.phase+":"+t.updatedAt;
  if(!force&&pageKey===key)return;
  pageKey=key;
  try{
    const reply=await bridge("preview_files");
    if(pageKey!==key||state.task?.id!==t.id)return;
    updatePages(reply);
  }catch{
    if(pageKey===key&&state.task?.id===t.id){pageKey="";updatePages(null);}
  }
}
async function renderPreview(){
  invalidatePreview();
  const serial=displayToken, id=state.task?.id, path=$("previewPage").value;
  if(!id||!path)return;
  $("refreshPreview").disabled=true;
  try{
    const data=await bridge("preview_page",{path});
    if(serial!==displayToken||state.task?.id!==id||panel!=="preview"||$("evidence").hidden)return;
    $("previewFrame").srcdoc=makeStaticPreview(path,data);
    $("previewFrame").hidden=false;
  }catch(e){
    if(serial===displayToken)message("previewError",describeError(e));
  }finally{$("refreshPreview").disabled=false;}
}
function selectPanel(next,focus=false){
  panel=next==="swarm"&&!$("swarmTab").hidden?"swarm":next==="preview"&&pages.length?"preview":"changes";
  for(const [id,show] of [["changesTab",panel==="changes"],["previewTab",panel==="preview"],["swarmTab",panel==="swarm"]]){
    $(id).setAttribute("aria-selected",String(show));$(id).tabIndex=show?0:-1;
    if(show&&focus)$(id).focus();
  }
  $("changesPane").hidden=panel!=="changes";
  $("previewPane").hidden=panel!=="preview";
  $("swarmPane").hidden=panel!=="swarm";
  if(panel==="preview")void renderPreview();else{invalidatePreview();if(panel==="changes")paintEvidence(state.task);else drawSwarm(state.task?.swarm);}
}
function review(open,wanted){
  if(open&&(!state.task||draft))return;
  $("evidence").hidden=!open;
  $("resizeReview").hidden=!open;
  if(!open){
    $("body").classList.remove("review-full");
    $("expandReview").setAttribute("aria-pressed","false");
    invalidatePreview();
  }
  $("body").classList.toggle("evidence-open",open);
  $("review").setAttribute("aria-expanded",String(open));
  updateReviewFocus();
  if(open)selectPanel(wanted||(files.length?"changes":!$("swarmTab").hidden?"swarm":pages.length?"preview":"changes"));
}

async function run(action, payload = {}) {
  if (busy || !ready) return false;
  busy = true;
  message("notice", "");
  controls();
  try {
    const reply = await bridge(action, payload);
    if (!sync(reply, true)) await refresh(true);
    return true;
  } catch (err) {
    message("notice", describeError(err));
    await refresh(true);
    return false;
  } finally {
    busy = false;
    controls();
  }
}

function toggleProject(open){
  $("liveOptions").hidden=!open;
  $("projectToggle").setAttribute("aria-expanded",String(open));
}
$("projectToggle").addEventListener("click",()=>toggleProject($("liveOptions").hidden));
function clearProject() {
  project=null;
  $("projectPreview").hidden=true;
  $("allowSource").checked=false;
  message("projectNotice","");
  controls();
}
$("repo").addEventListener("input",clearProject);
$("allowSource").addEventListener("change",controls);
async function inspectProject() {
  if(projectBusy || busy) return;
  const repo=$("repo").value.trim();
  if(!repo)return;
  clearProject();
  projectBusy=true;controls();
  try{
    const result=await bridge("inspect_project",{repo});
    if($("repo").value.trim()!==repo)return;
    project=result;
    $("previewPath").textContent=result.repo.split(/[\\/]/).at(-1);
    $("previewPath").title=result.repo;
    $("previewCommit").textContent=result.head.slice(0,8);
    $("previewCounts").textContent=result.files.length+" 个已提交文件 · 排除 "+result.skipped+" 项";
    $("previewFiles").replaceChildren(...result.files.map(file=>{const li=document.createElement("li");li.textContent=file;return li;}));
    $("previewList").open=false;
    $("projectPreview").hidden=false;
    void refresh(true);
  }catch(e){message("projectNotice",describeError(e));}
  finally{projectBusy=false;controls();}
}
$("inspectProject").addEventListener("click",()=>void inspectProject());
$("pickProject").addEventListener("click", async () => {
  if(projectBusy || busy) return;
  projectBusy=true;controls();
  try{
    const picked=await bridge("pick_project");
    if(picked?.path){$("repo").value=picked.path;projectBusy=false;await inspectProject();}
  }catch(e){message("projectNotice",describeError(e));}
  finally{projectBusy=false;controls();}
});
$("exportPatch").addEventListener("click",async()=>{
  if(exportBusy||!state.task)return;
  const id=state.task.id;
  exportBusy=true;controls();
  try{
    const result=await bridge("export_patch");
    exportedFor=id;$("exportPath").textContent=result.path;message("notice","");
  }catch(e){message("notice",describeError(e));review(false);}
  finally{exportBusy=false;controls();}
});
$("openExports").addEventListener("click",()=>void run("open_exports"));

$("demoMode").addEventListener("click", () => setMode("demo"));
$("liveMode").addEventListener("click", () => setMode("live"));
$("settings").setAttribute("aria-label", "设置");
$("review").setAttribute("aria-label", "工作面板");
const overlay = matchMedia("(max-width: 980px)");
function updateReviewFocus() {
  document.querySelector(".content").inert = !$("evidence").hidden && (overlay.matches || $("body").classList.contains("review-full"));
}
overlay.addEventListener("change", updateReviewFocus);
$("newTask").addEventListener("click",()=>{window.dispatchEvent(new Event("task-composer-reset"));setView(true,true)});
$("expandReview").addEventListener("click", () => {
  const full = $("body").classList.toggle("review-full");
  updateReviewFocus();
  $("expandReview").setAttribute("aria-pressed",String(full));
  $("expandReview").setAttribute("aria-label",full ? "还原分栏面板" : "全宽面板");
});
$("diffFile").addEventListener("change", event => {selectedFile=Number(event.target.value);drawDiff();});
$("wrapDiff").addEventListener("click", () => {
  wrapDiff=!wrapDiff; $("wrapDiff").setAttribute("aria-pressed",String(wrapDiff));
  $("diffEvidence").querySelector("pre")?.classList.toggle("wrap",wrapDiff);
});
$("refreshDiff").addEventListener("click", () => void run("diff"));
$("completeReview").addEventListener("click", async () => {
  if (await run("complete_review")) $("closeReview").focus();
});
const splitter = $("resizeReview");
function adjustReview(value) {
  reviewWidth=Math.round(Math.max(35,Math.min(70,value)));
  $("body").style.setProperty("--review-width",reviewWidth+"%");
  splitter.setAttribute("aria-valuenow",String(reviewWidth));
}
splitter.addEventListener("keydown", event => {
  if (!["ArrowLeft","ArrowRight","Home","End"].includes(event.key)) return;
  event.preventDefault();
  adjustReview(event.key==="Home" ? 35 : event.key==="End" ? 70 : reviewWidth + (event.key==="ArrowLeft" ? 3 : -3));
});
splitter.addEventListener("pointerdown", event => {
  if (event.button!==0) return;
  splitter.setPointerCapture(event.pointerId); splitter.focus();
});
splitter.addEventListener("pointermove", event => {
  if (!splitter.hasPointerCapture(event.pointerId)) return;
  const rect=$("body").getBoundingClientRect();
  adjustReview(100*(rect.right-event.clientX)/rect.width);
});
splitter.addEventListener("dblclick", () => adjustReview(46));
document.addEventListener("keydown", event => {
  if(event.key==="Escape" && !$("settingsDialog").open && !$("evidence").hidden) { review(false); $("review").focus(); }
});
$("review").addEventListener("click", () => { const open=$("evidence").hidden; review(open); if(open) $(panel==="swarm"?"swarmTab":panel==="preview"?"previewTab":"changesTab").focus(); });
$("viewChanges").addEventListener("click",()=>{review(true,"changes");$("changesTab").focus()});
const panels=[["changesTab","changes"],["swarmTab","swarm"],["previewTab","preview"]];
for(const [id,name] of panels){
  $(id).addEventListener("click",()=>selectPanel(name,true));
  $(id).addEventListener("keydown",e=>{
   if(!["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;
   const show=panels.filter(([tab])=>!$(tab).hidden);if(show.length<2)return;
   e.preventDefault();const i=show.findIndex(x=>x[0]===id);
   selectPanel(show[e.key==="Home"?0:e.key==="End"?show.length-1:(i+(e.key==="ArrowLeft"?show.length-1:1))%show.length][1],true);
  });
}
$("previewPage").addEventListener("change",renderPreview);
$("refreshPreview").addEventListener("click",async()=>{if(state.task)await discoverPreview(state.task,true);if(panel==="preview")await renderPreview()});
$("closeReview").addEventListener("click", () => { review(false); $("review").focus(); });
$("resume").addEventListener("click", () => void run("resume"));
$("test").addEventListener("click", async () => { if (await run("test")) {review(true); $("closeReview").focus();} });
$("openWorkspace").addEventListener("click", () => void run("open_workspace"));
$("composer").addEventListener("submit", async event => {
  event.preventDefault();
  if ($("start").disabled) return;
  const goal = $("goal").value.trim();
  if (!goal) {
    message("notice", "请填写任务目标或验收标准。");
    $("goal").focus();
    return;
  }
  if(typeof openScheduleForm==="function"&&window.scheduleDraftPending){openScheduleForm();return;}
  const payload = mode === "demo" ? {goal, mode, interrupt:$("interrupt").checked}
    : {goal, mode, planId:project?.id, providerId:state.connection?.id, allowSource:$("allowSource").checked,swarm:$("swarmToggle").getAttribute("aria-pressed")==="true",skill:typeof selectedSkill==="string"?selectedSkill:""};
  if (await run("start", payload)) { $("goal").value = ""; clearProject();toggleProject(false);window.dispatchEvent(new Event("task-composer-reset"));setView(false,true); }
  else if(mode==="live"){ $("allowSource").checked=false;controls(); }
});
$("goal").addEventListener("keydown", event => {
  // 中文输入法按回车选词时，不触发开始任务。
  if (event.isComposing || event.keyCode === 229) return;
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !$("start").disabled) {
    event.preventDefault();
    $("composer").requestSubmit($("start"));
  }
});
function settingsTab(name, focus = false) {
  const isAppearance = name === "appearance";
  $("appearancePane").hidden = !isAppearance;
  $("settingsForm").hidden = isAppearance;
  for (const [id, on] of [["appearanceTab",isAppearance],["modelTab",!isAppearance]]) {
    const tab = $(id);
    tab.setAttribute("aria-selected",String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on && focus) tab.focus();
  }
}
for (const [id, name] of [["appearanceTab","appearance"],["modelTab","model"]]) {
  $(id).addEventListener("click", () => settingsTab(name,true));
  $(id).addEventListener("keydown", event => {
    if (!["ArrowLeft","ArrowRight","Home","End"].includes(event.key)) return;
    event.preventDefault();
    settingsTab(event.key === "Home" ? "appearance" : event.key === "End" ? "model" : name === "appearance" ? "model" : "appearance",true);
  });
}
for (const option of $("appearancePane").querySelectorAll('input[name="theme"]')) {
  option.addEventListener("change", () => {
    if (!option.checked || !themeIds.includes(option.value)) return;
    applyTheme(option.value);
    try { localStorage.setItem(themeKey,option.value); message("appearanceNotice",""); }
    catch { message("appearanceNotice","配色已切换，但未能保存到下次启动。"); }
  });
}
$("settings").addEventListener("click", () => {
  const profiles=state.profiles || [];
  $("profiles").replaceChildren(new Option("手动填写地址和模型",""),...profiles.map(p=>new Option(p.model+" · "+new URL(p.baseURL).host,p.id)));
  $("profiles").value=profiles.find(p=>p.id===state.connection?.id)?.id || "";
  $("rememberKey").checked=false;
  if (state.connection?.baseURL) $("baseURL").value = state.connection.baseURL;
  if (state.connection?.model) $("model").value = state.connection.model;
  message("settingsNotice", "");
  settingsControls();
  for (const option of $("appearancePane").querySelectorAll('input[name="theme"]')) {
    option.checked = option.value === document.documentElement.dataset.theme;
  }
  settingsTab("appearance");
  $("settingsDialog").showModal();
  ( $("appearancePane").hidden ? $("modelTab") : $("appearanceTab") ).focus();
});
$("modelShortcut").addEventListener("click",()=>{$("settings").click();settingsTab("model",true)});
$("closeSettings").addEventListener("click", () => $("settingsDialog").close());
$("settingsDialog").addEventListener("close", () => { $("apiKey").value = ""; });
function settingsControls(){
  const current=$("baseURL").value.trim().replace(/[/]+$/,"")===state.connection?.baseURL && $("model").value.trim()===state.connection?.model;
  $("forgetKey").hidden=!(current&&state.remembered);
  $("saveSettings").disabled=settingsBusy;
  $("probeSettings").disabled=settingsBusy;
  $("forgetKey").disabled=settingsBusy;
  message("credentialState",current&&state.remembered
    ? "这个模型有已保存的 Windows 密钥。新密钥只有勾选时才会替换已保存的密钥。"
    : "不勾选时，新输入的密钥仅用于本次会话。");
}
for(const id of ["baseURL","model"])$(id).addEventListener("input",settingsControls);
$("profiles").addEventListener("change",()=>{
  const x=(state.profiles||[]).find(p=>p.id===$("profiles").value);
  if(x){$("baseURL").value=x.baseURL;$("model").value=x.model;}
  $("apiKey").value="";$("rememberKey").checked=false;
  message("settingsNotice","");settingsControls();
});
function modelForm(){
  const baseURL=$("baseURL").value.trim(), model=$("model").value.trim();
  try{
    const endpoint=new URL(baseURL);
    const local=["localhost","127.0.0.1"].includes(endpoint.hostname);
    if(!((endpoint.protocol==="https:")||(endpoint.protocol==="http:"&&local))||endpoint.username||endpoint.password||endpoint.hash||endpoint.search||!model)throw new Error();
    return {provider:"openai-compatible",baseURL,model,apiKey:$("apiKey").value.trim(),remember:$("rememberKey").checked};
  }catch{message("settingsNotice","请输入有效的 HTTPS API 地址、模型 ID。本机回环地址支持 HTTP。");return null;}
}
function showSettingsResult(words,ok=false){
  $("settingsNotice").classList.toggle("positive",ok);
  message("settingsNotice",words);
}
async function modelAction(action){
  if(settingsBusy)return;
  const payload=action==="forget_credential"?{}:modelForm();
  if(!payload)return;
  settingsBusy=true;settingsControls();
  showSettingsResult(action==="probe_connection"?"正在发送一次短请求…":"");
  try{
    const reply=await bridge(action,payload);
    if(action==="probe_connection"){
      showSettingsResult((diagnose[reply.code]||"无法确认连接结果。")+(reply.status?"（HTTP "+reply.status+"）":""),reply.code==="passed");
      return;
    }
    if(!sync(reply))await refresh(true);
    if(action==="forget_credential"){
      showSettingsResult("已清除 Windows 中保存的密钥。本次会话仍可继续使用。",true);return;
    }
    if(!state.configured)throw new Error("模型设置尚未确认。");
    $("apiKey").value="";
    if(reply.credentialNotice){showSettingsResult(reply.credentialNotice);return;}
    $("settingsDialog").close();message("notice","");
  }catch(error){showSettingsResult(describeError(error));}
  finally{settingsBusy=false;settingsControls();controls();}
}
$("settingsForm").addEventListener("submit",event=>{event.preventDefault();void modelAction("configure");});
$("probeSettings").addEventListener("click",()=>void modelAction("probe_connection"));
$("forgetKey").addEventListener("click",()=>void modelAction("forget_credential"));

setMode("live");
controls();
void refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 1800);

