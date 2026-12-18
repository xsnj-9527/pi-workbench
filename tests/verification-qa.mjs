import assert from 'node:assert/strict';
import {makeVerificationPrompt,parseVerificationRecipe,renderVerificationMarkdown} from '../engine/verification.mjs';

const fixture={objective:'验证设置切换后的显示',prerequisites:['启动现有工作副本'],
 steps:[{action:'打开设置并切换主题',expected:'新主题立即生效',evidence:'保存当前设置页截图'}],
 cleanup:['恢复测试账户的原主题']};
const prompt=makeVerificationPrompt('  验收主题切换。  ');
assert.match(prompt,/验收主题切换/);
assert.match(prompt,/不运行命令、不写文件/);
assert.match(prompt,/漏洞复现/);
assert.throws(()=>makeVerificationPrompt(' '));
const raw=JSON.stringify(fixture);
for(const representation of [raw,'  '+raw+'\n','~~~json\n'+raw+'\n~~~','\x60\x60\x60json\r\n'+raw+'\r\n\x60\x60\x60']){
 const result=parseVerificationRecipe(representation);
 assert.deepEqual(result,{status:'candidate',...fixture});
}
for(const x of [
 'blah '+raw, raw+' unrelated', '', '{}','null',[],'x'.repeat(13000),
 JSON.stringify({...fixture,status:'verified'}),
 JSON.stringify({...fixture,verified:true}),
 JSON.stringify({...fixture,steps:[]}),
 JSON.stringify({...fixture,steps:[{action:'打开设置',expected:'已生效'}]}),
 JSON.stringify({...fixture,steps:[{action:'打开设置',expected:'生效',evidence:'截图',verified:true}]}),
 JSON.stringify({...fixture,steps:[{...fixture.steps[0],evidence:'foo\nbar'}]}),
 JSON.stringify({...fixture,cleanup:Array(6).fill('清理')}),
])assert.throws(()=>parseVerificationRecipe(x));
const r=parseVerificationRecipe(raw);
const markdown=renderVerificationMarkdown(r,{project:'样例 <project>',head:'abc123'});
assert.match(markdown,/未执行 \/ 未验证/);
assert.match(markdown,/样例 &lt;project&gt;/);
assert.match(markdown,/abc123/);
assert.match(markdown,/拟采集证据：保存当前设置页截图/);
assert.match(markdown,/恢复测试账户的原主题/);
const escaped=renderVerificationMarkdown({...r,objective:'[Run](javascript:bad) <script>'});
assert.equal(escaped.includes('<script>'),false);assert.equal(escaped.includes('[Run]('),false);
assert.throws(()=>renderVerificationMarkdown({...r,status:'verified'}));
console.log('PASS verification prompt, strict bounded schema, unsupported status rejection, safe Markdown, candidate evidence wording');
