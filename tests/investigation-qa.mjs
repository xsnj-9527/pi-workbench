import assert from "node:assert/strict";
import {prepareInvestigation} from "../engine/investigation.mjs";

const boundary = "用户要调查的问题（JSON 字符串）：";
const question = (spec) => JSON.parse(spec.goal.slice(spec.goal.indexOf(boundary) + boundary.length));

const input = '定位队列为何卡住\r\n复现描述："任务已提交"，但界面没变化。';
const spec = prepareInvestigation(input);
assert.ok(Object.isFrozen(spec));
assert.deepEqual(Object.keys(spec), ["id", "label", "readOnly", "requestLimit", "goal"]);
assert.equal(spec.id, "investigation");
assert.equal(spec.readOnly, true);
assert.equal(spec.requestLimit, 5);
assert.match(spec.goal, /不编辑任何文件.*不运行命令或测试/);
assert.match(spec.goal, /证据不足.*函数或关键语句/s);
assert.equal(question(spec), input.replace("\r\n", "\n"));
assert.deepEqual(prepareInvestigation(input), spec);

const tricky = '记录"\n并保留反斜杠\\，输入里夹杂\x00\x1b\u202E非法控制符';
assert.equal(question(prepareInvestigation(tricky)), '记录"\n并保留反斜杠\\，输入里夹杂非法控制符');
assert.equal(question(prepareInvestigation("💡".repeat(4000))), "💡".repeat(3000));
for (const empty of ["", " \t \r\n\u0000", undefined, true, {goal: "unsafe"}]) {
  assert.throws(() => prepareInvestigation(empty), /填写要调查的问题/);
}
console.log("PASS investigation: forced read-only spec, bounded request/goal, reproducible evidence prompt");
