
"use strict";

// 模板在内存中解析，绝不把原始项目 HTML 放进应用页。
function makeStaticPreview(page,{html,styles}){
 const source=document.createElement("template"); source.innerHTML=html;
 const out=document.createElement("div");
 const allowed=new Set("a abbr address article aside b blockquote br button caption cite code col colgroup dd details div dl dt em fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img input label legend li main mark nav ol p picture pre s section small span strong sub summary sup table tbody td textarea tfoot th thead time tr u ul".split(" "));
 const skip=new Set("script iframe object embed svg math noscript template meta base title link style audio video".split(" "));
 const attr=new Set("id class title role lang dir hidden colspan rowspan scope for name value type checked open disabled placeholder alt width height datetime aria-label aria-hidden".split(" "));
 let count=0;
 function copy(parent,n,depth=0){
   if(++count>9000||depth>75)return;
   if(n.nodeType===Node.TEXT_NODE){parent.append(document.createTextNode(n.textContent));return;}
   if(n.nodeType!==Node.ELEMENT_NODE||n.namespaceURI!=="http://www.w3.org/1999/xhtml")return;
   const tag=n.localName;
   if(skip.has(tag))return;
   if(!allowed.has(tag)){for(const child of n.childNodes)copy(parent,child,depth+1);return;}
   const el=document.createElement(tag);
   for(const {name,value} of n.attributes){if(attr.has(name)&&value.length<2048)el.setAttribute(name,value);}
   if(tag==="button")el.type="button";
   if(tag==="input"&&!["text","checkbox","radio","number","search","email","range"].includes(el.type)){el.type="text";el.disabled=true;}
   for(const child of n.childNodes)copy(el,child,depth+1);
   parent.append(el);
 }
 for(const child of source.content.childNodes)copy(out,child);
 const css=[];
 for(const element of source.content.querySelectorAll("style,link[rel~='stylesheet']")){
   if(element.localName==="style"){css.push(element.textContent);continue;}
   const ref=element.getAttribute("href")||"";
   try{
    if(!ref||/^[/\\]{2}|[:\\]/.test(ref))continue;
    const target=new URL(ref,"https://snapshot.invalid/"+page.split("/").map(encodeURIComponent).join("/"));
    const local=target.pathname.slice(1).split("/").map(decodeURIComponent).join("/");
    if(target.origin==="https://snapshot.invalid"&&Object.hasOwn(styles||{},local))css.push(styles[local]);
   }catch{/* 无效或外部样式不加载。 */}
 }
 // 即使 CSS 含不可信字符也不能结束 style 标签。子框不允许网络、脚本或导航权限。
 const sheet=css.join("\n").replaceAll("<","\\3c ");
 return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src \'none\'; connect-src \'none\'; form-action \'none\'; base-uri \'none\'"><style>'+sheet+'</style></head><body>'+out.innerHTML+"</body></html>";
}
