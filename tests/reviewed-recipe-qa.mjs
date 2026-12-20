import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = path.join(here, '..', 'engine', 'main.mjs');
const skillsUi = path.join(here, '..', 'ui', 'skills.js');

// UI 侧：readyRecipe 必须同时认 review 与 reviewed（complete_review 后 phase 变为 reviewed）。
const uiSource = readFileSync(skillsUi, 'utf8');
assert.ok(
  uiSource.includes('["review","reviewed"].includes(t?.phase)'),
  'ui/skills.js readyRecipe should allow both review and reviewed phases',
);
assert.ok(
  !uiSource.includes('t?.phase==="review"&&t.recipe'),
  'ui/skills.js readyRecipe must not require phase === "review" only',
);

const recipeMarkdown = '# 项目验收方案\n\n> **候选方案 · 未执行 / 未验证。**\n\n## 目标\n\n验证清单在已审阅后仍可导出。\n';
const recipe = {
  status: 'candidate',
  objective: '验证清单在已审阅后仍可导出',
  prerequisites: ['已打开测试工作副本'],
  steps: [{ action: '打开验收清单', expected: '内容可见', evidence: '截图验收清单区域' }],
  cleanup: ['关闭临时窗口'],
};
const taskId = '11111111-2222-3333-4444-555555555555';

const stateDir = mkdtempSync(path.join(tmpdir(), 'pi-reviewed-recipe-'));
const stateReal = (await import('node:fs')).realpathSync(stateDir);
const workspace = path.join(stateReal, 'workspaces', taskId);
mkdirSync(workspace, { recursive: true });
writeFileSync(
  path.join(stateReal, 'state.json'),
  JSON.stringify({
    task: {
      id: taskId,
      title: '验收清单已审阅回归',
      goal: '验证清单在已审阅后仍可导出',
      workspace,
      mode: 'live',
      phase: 'review',
      skill: 'verification',
      recipe,
      recipeMarkdown,
      events: [],
      diff: '',
      test: null,
      updatedAt: Date.now(),
    },
    history: [],
    settings: null,
    profiles: [],
    recentProjects: [],
    schedules: [],
    plugins: { swarm: true, investigation: true, verification: true },
  }),
  { mode: 0o600 },
);

const child = spawn(process.execPath, [engine, '--state', stateReal], {
  stdio: ['pipe', 'pipe', 'inherit'],
  windowsHide: true,
});
const lines = createInterface({ input: child.stdout });
const waiters = new Map();
let seq = 0;
lines.on('line', (line) => {
  const r = JSON.parse(line);
  const pair = waiters.get(r.id);
  if (!pair) return;
  waiters.delete(r.id);
  clearTimeout(pair.timer);
  r.error ? pair.reject(new Error(r.error)) : pair.resolve(r.result);
});
child.on('exit', () => {
  for (const [, pair] of waiters) { clearTimeout(pair.timer); pair.reject(new Error('engine exited early')); }
  waiters.clear();
});
const req = (action, payload = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  const timer = setTimeout(() => { waiters.delete(id); reject(new Error('timeout waiting for ' + action)); }, 8000);
  waiters.set(id, { resolve, reject, timer });
  child.stdin.write(JSON.stringify({ id, action, payload }) + '\n');
});

try {
  const before = await req('status');
  assert.equal(before.task.phase, 'review');
  assert.equal(before.task.skill, 'verification');

  // 基线：review 阶段可导出（seed 有效）。
  const first = await req('export_recipe');
  assert.match(first.path, /\.md$/);
  assert.equal(readFileSync(first.path, 'utf8'), recipeMarkdown);

  // 标记已审阅：phase 变为 reviewed。
  const reviewed = await req('complete_review');
  assert.equal(reviewed.task.phase, 'reviewed');

  // 回归核心：reviewed 阶段仍可导出验收清单，且内容不变。
  const second = await req('export_recipe');
  assert.match(second.path, /\.md$/);
  assert.equal(readFileSync(second.path, 'utf8'), recipeMarkdown);
  assert.notEqual(second.path, first.path);

  const after = await req('status');
  assert.equal(after.task.phase, 'reviewed');

  console.log('PASS reviewed phase keeps verification recipe visible (UI gate) and export_recipe succeeds');
} finally {
  lines.close();
  if (child.exitCode === null) {
    const done = new Promise((r) => child.once('exit', r));
    child.stdin.end();
    await done;
  }
  rmSync(stateReal, { recursive: true, force: true });
}
