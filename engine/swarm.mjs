// 本地蜂群只编排三名只读助手；所有执行与权限由调用端提供。
export const swarmRoles = Object.freeze([
  Object.freeze({id: "scope", label: "改动范围", focus: "检查完成任务所需的最小改动范围，列出相关文件和实施顺序。只写建议，不做修改。"}),
  Object.freeze({id: "tests", label: "测试建议", focus: "从任务目标出发，提出可复现的正常与边界场景及验收断言。不运行命令或测试。"}),
  Object.freeze({id: "outcome", label: "交付核对", focus: "核对任务描述有无矛盾、遗漏或需用户确认的条件，给出简短交付清单。不要猜测已执行的结果。"}),
]);

const NOTE_LIMIT = 700;
function safeNote(value, redact) {
  let text = value.slice(0, 24_000);
  const secrets = Array.isArray(redact) ? redact : [];
  for (const secret of secrets) {
    if (typeof secret === "string" && secret) text = text.split(secret).join("[已隐藏]");
  }
  // 如截断恰好落在密钥内部，也不保留截断边界的片段。
  if (value.length > 24_000) {
    for (const secret of secrets) {
      if (typeof secret !== "string" || !secret) continue;
      for (let n = Math.min(secret.length - 1, text.length); n > 0; n--) {
        if (text.endsWith(secret.slice(0, n))) {
          text = text.slice(0, -n) + "[已隐藏]";
          break;
        }
      }
    }
  }
  text = text
    .replace(/\bBearer[ \t]+[^\s"'<>]+/giu, "Bearer [已隐藏]")
    .replace(/\b(?:sk|oc_sk|sk-or)-[a-z0-9_-]{6,}\b/giu, "[已隐藏]")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  const chars = Array.from(text);
  if (chars.length > NOTE_LIMIT) return chars.slice(0, NOTE_LIMIT - 1).join("") + "…";
  return text;
}

export async function runSwarm({runWorker, onUpdate, redact = [], signal} = {}) {
  if (typeof runWorker !== "function") throw new TypeError("蜂群缺少工作适配器。");
  const items = swarmRoles.map(({id, label}) => ({id, label, status: "queued"}));
  const emit = (item) => {
    // 观察者故障不影响工作，且只能拿到状态快照。
    if (typeof onUpdate !== "function") return;
    try { onUpdate({...item}); } catch { /* 忽略纯 UI 更新失败 */ }
  };
  items.forEach(emit);
  let cursor = 0;
  const update = (i, status, note) => {
    items[i].status = status;
    if (note) items[i].note = note;
    emit(items[i]);
  };
  const next = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      if (signal?.aborted) { update(i, "cancelled"); continue; }
      update(i, "running");
      if (signal?.aborted) { update(i, "cancelled"); continue; }
      try {
        const result = await runWorker(swarmRoles[i], {signal});
        if (signal?.aborted) update(i, "cancelled");
        else if (typeof result !== "string") update(i, "failed", "未收到可用建议。");
        else {
          // 先清洗判定再一次性派发状态：不得先发 done 再改为 failed。
          const note = safeNote(result, redact);
          if (!note) update(i, "failed", "未收到可用建议。");
          else update(i, "done", note);
        }
      } catch {
        // 不返回供应商错误、原始请求或密钥；不会重试。
        update(i, signal?.aborted ? "cancelled" : "failed", signal?.aborted ? undefined : "未能获取建议。");
      }
    }
  };
  await Promise.all([next(), next()]);
  return items.map(item => ({...item}));
}
