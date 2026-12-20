import assert from "node:assert/strict";
import {setTimeout as pause} from "node:timers/promises";
import {runSwarm, swarmRoles} from "../engine/swarm.mjs";

const secret = "sample-key-private-0123";
const events = [], calls = [];
let active = 0, maximum = 0;
const results = await runSwarm({
  redact: [secret],
  onUpdate(event) {
    events.push({...event});
    event.status = "observer mutation";
    if (event.id === "scope") throw new Error("observer fault");
  },
  runWorker: async (role) => {
    calls.push(role.id);
    active++;
    maximum = Math.max(active, maximum);
    try {
      await pause(10);
      if (role.id === "tests") throw new Error("provider response: Bearer " + secret);
      if (role.id === "scope") return "建议\x00\x1b\u202E " + secret + " Bearer other-key sk-sample1234\n" + "长".repeat(800);
      return "同一目标，独立建议。";
    } finally { active--; }
  }
});
assert.equal(maximum, 2);
assert.deepEqual(calls, ["scope", "tests", "outcome"]);
assert.deepEqual(results.map(x => x.status), ["done", "failed", "done"]);
assert.deepEqual(results.map(x => x.id), swarmRoles.map(x => x.id));
for (const id of calls) {
  assert.deepEqual(events.filter(x => x.id === id).map(x => x.status),
    ["queued", "running", id === "tests" ? "failed" : "done"]);
}
assert.equal(Array.from(results[0].note).length, 700);
assert.match(results[0].note, /已隐藏/);
assert.doesNotMatch(JSON.stringify(results), /sample-key|other-key|sk-sample|provider response|observer mutation/);
assert.doesNotMatch(results[0].note, /[\x00\x1b\u202e]/u);
assert.equal(results[1].note, "未能获取建议。");
assert.equal(results[2].note, "同一目标，独立建议。");

const controller = new AbortController(), started = [];
const cancelled = await runSwarm({
  signal: controller.signal,
  runWorker: async (role, {signal}) => {
    started.push(role.id);
    assert.equal(signal, controller.signal);
    if (role.id === "scope") controller.abort();
    return "不显示已取消结果";
  },
});
assert.deepEqual(started, ["scope"]);
assert.ok(cancelled.every(item => item.status === "cancelled" && !item.note));
assert.ok((await runSwarm({runWorker: async () => null})).every(item => item.status === "failed"));

// 空建议回归：空格换行、仅控制字符清洗后为空应直接 failed（不得先发 done），正常建议保持 done 并显示处理后文本。
const emptyEvents = [], emptyCalls = [];
let eActive = 0, eMaximum = 0;
const emptyResults = await runSwarm({
  onUpdate(event) { emptyEvents.push({...event}); },
  runWorker: async (role) => {
    emptyCalls.push(role.id);
    eActive++;
    eMaximum = Math.max(eMaximum, eActive);
    try {
      await pause(5);
      if (role.id === "scope") return "  \n\t \r\n ";
      if (role.id === "tests") return "\u0000\u0007\u001b\u001f\u202e\u2066";
      return "  正常建议\x00保持简短。\n";
    } finally { eActive--; }
  }
});
assert.ok(eMaximum <= 2);
assert.deepEqual(emptyCalls, swarmRoles.map(x => x.id));
assert.deepEqual(emptyResults.map(x => x.id), swarmRoles.map(x => x.id));
assert.deepEqual(emptyResults.map(x => x.status), ["failed", "failed", "done"]);
assert.equal(emptyResults[0].note, "未收到可用建议。");
assert.equal(emptyResults[1].note, "未收到可用建议。");
assert.ok(emptyResults[0].note.trim().length > 0);
assert.ok(emptyResults[1].note.trim().length > 0);
assert.equal(emptyResults[2].note, "正常建议保持简短。");
for (const id of emptyCalls) {
  assert.deepEqual(emptyEvents.filter(x => x.id === id).map(x => x.status),
    ["queued", "running", id === "outcome" ? "done" : "failed"]);
}

// 取消优先于空建议判定：中止后返回空白仍为 cancelled 且无 note，不发 done/failed。
const emptyAbort = new AbortController(), cancelEvents = [];
const emptyCancelled = await runSwarm({
  signal: emptyAbort.signal,
  onUpdate(event) { cancelEvents.push({...event}); },
  runWorker: async (role, {signal}) => {
    assert.equal(signal, emptyAbort.signal);
    emptyAbort.abort();
    return "  \n ";
  },
});
assert.ok(emptyCancelled.every(item => item.status === "cancelled" && !item.note));
assert.deepEqual(cancelEvents.filter(x => x.id === "scope").map(x => x.status),
  ["queued", "running", "cancelled"]);
console.log("PASS swarm: stable roles, parallelism <=2, isolated failure, no retries, cancellation, bounded redacted notes");
