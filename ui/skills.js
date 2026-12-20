
"use strict";
let selectedSkill="", hexBusy=false, recipeBusy=false, recipeTask=null;
const projectSkills={investigation:"只读调查",verification:"项目验收"};
function changeSkill(skill){
 selectedSkill=Object.hasOwn(projectSkills,skill)&&state.plugins?.[skill]===true&&mode==="live"?skill:"";
 $("skillMenu").open=false;
 updateExtras();
}
function updateSkills(){
 if(selectedSkill&&(mode!=="live"||!state.plugins?.[selectedSkill]))selectedSkill="";
 const locked=busy||state.task?.phase==="running"||window.scheduleDraftPending;
 $("skillMenu").hidden=mode!=="live"||!(state.plugins?.investigation||state.plugins?.verification);
 $("skillMenu").classList.toggle("chosen",!!selectedSkill);
 $("skillLabel").textContent=projectSkills[selectedSkill]||"技能";
 $("skillPickInvestigation").hidden=!state.plugins?.investigation;
 $("skillPickVerification").hidden=!state.plugins?.verification;
 for(const [id,skill] of [["skillPickDefault",""],["skillPickInvestigation","investigation"],["skillPickVerification","verification"]]){
  $(id).disabled=locked;$(id).setAttribute("aria-pressed",String(skill===selectedSkill));
 }
 $("investigationEnable").checked=!!state.plugins?.investigation;
 $("verificationEnable").checked=!!state.plugins?.verification;
 if(selectedSkill){
  toggleSwarm(false);
  $("swarmToggle").disabled=true;
 }
 $("recipeExport").disabled=recipeBusy;
 $("recipeSaved").hidden=state.task?.id!==recipeTask||!recipeTask;
}
let recipeMarker="";
function drawRecipe(recipe){
 const fingerprint=JSON.stringify(recipe);if(fingerprint===recipeMarker)return;recipeMarker=fingerprint;
 const host=$("recipeBody"), list=document.createElement("ol");list.className="recipe-steps";
 const notes=(title,values)=>{
  if(!values.length)return null;
  const d=document.createElement("details"),label=document.createElement("summary"),ul=document.createElement("ul");
  label.textContent=title;for(const value of values){const li=document.createElement("li");li.textContent=value;ul.append(li);}
  d.append(label,ul);return d;
 };
 for(const {action,expected,evidence} of recipe.steps){
  const li=document.createElement("li"), title=document.createElement("strong"), what=document.createElement("p"), proof=document.createElement("p");
  title.textContent=action;what.textContent="预期："+expected;proof.textContent="取证："+evidence;
  li.append(title,what,proof);list.append(li);
 }
 host.replaceChildren(...[notes("前置条件",recipe.prerequisites),list,notes("清理",recipe.cleanup)].filter(Boolean));
}
function paintSkillTask(t){
 const label=projectSkills[t?.skill];
 if(label){$("taskMode").textContent=label;$("taskMode").hidden=false;}
 else if(t?.mode==="demo")$("taskMode").textContent="离线演示";
  const readyRecipe=Boolean(["review","reviewed"].includes(t?.phase)&&t.recipe&&t.recipeMarkdown);
 $("recipeResult").hidden=!readyRecipe;
 if(readyRecipe){
  $("recipeTitle").textContent=t.recipe.objective;
  drawRecipe(t.recipe);
 }
}
$("skillPickDefault").addEventListener("click",()=>changeSkill(""));
$("skillPickInvestigation").addEventListener("click",()=>changeSkill("investigation"));
$("skillPickVerification").addEventListener("click",()=>changeSkill("verification"));
window.addEventListener("task-composer-reset",()=>{selectedSkill="";$("skillMenu").open=false;message("voiceHint","");});
for(const [id,skill] of [["investigationEnable","investigation"],["verificationEnable","verification"]]){
 $(id).addEventListener("change",async()=>{
  const toggle=$(id);toggle.disabled=true;message("pluginNotice","");
  try{sync(await bridge("plugin_config",{name:skill,enabled:toggle.checked}));}
  catch(e){message("pluginNotice",describeError(e));toggle.checked=!!state.plugins?.[skill];}
  finally{toggle.disabled=false;}
 });
}
$("recipeExport").addEventListener("click",async()=>{
 if(recipeBusy||!state.task)return;
 recipeBusy=true;updateSkills();message("recipeError","");
 try{
  const result=await bridge("export_recipe");recipeTask=state.task?.id;
  $("recipePath").textContent=result.path;$("recipePath").title=result.path;
 }catch(e){message("recipeError",describeError(e));}
 finally{recipeBusy=false;updateSkills();}
});
$("openRecipeFolder").addEventListener("click",()=>void run("open_exports"));
$("hexVoice").addEventListener("click",async()=>{
 if(hexBusy)return;
 hexBusy=true;$("hexVoice").disabled=true;message("voiceHint","");
 try{
  const result=await bridge("hex_open");
  if(!["running","launching"].includes(result?.status))throw new Error("HEX 未就绪。请先从桌面打开 HEX。");
  $("goal").focus({preventScroll:true});
  message("voiceHint",result.status==="launching"?"HEX 正在打开。回到此输入框，按你的 HEX 听写快捷键。":"请按你的 HEX 听写快捷键。转录只填入输入框，不会发送。");
 }catch(e){
  message("voiceHint",describeError(e));
 }finally{hexBusy=false;$("hexVoice").disabled=false;}
});
$("goal").addEventListener("input",()=>{if(!$("voiceHint").hidden)message("voiceHint","");});
updateSkills();
