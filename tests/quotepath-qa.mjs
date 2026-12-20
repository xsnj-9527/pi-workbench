import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const engine = path.join(rootDir, 'engine', 'main.mjs');
const cleanups = [];

function git(repo, ...args) {
  const r = spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8', windowsHide: true});
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

// splitPatch copied verbatim from ui/app.js:58-66 (importing it would run DOM code).
function splitPatch(task) {
  const patch = typeof task?.diff === 'string' ? task.diff : task?.diff?.patch;
  if (!patch?.trim()) return [];
  const labels = part => part.split('\n').find(line=>line.startsWith('+++ '))?.slice(4).split('\t')[0].replace(/^b\//,'');
  return patch.split(/^diff --git /m).filter(part=>part.trim()).map((part,i) => ({
    name:labels(part) === '/dev/null' ? part.split('\n').find(line=>line.startsWith('--- '))?.slice(6).split('\t')[0] || '已删除文件' : labels(part) || part.split('\n')[0].split(' b/').at(-1) || '改动 ' + (i+1),
    lines:part.trimEnd().split('\n')
  }));
}

// Seed a paused live task whose work copy already contains an edit to a
// Chinese-named file. The engine 'diff' action runs refresh() -> git diff.
const state = mkdtempSync(path.join(tmpdir(), 'pi-quotepath-state-'));
cleanups.push(() => rmSync(state, {recursive: true, force: true}));
const id = 'quotepath-task';
const workspace = path.join(state, 'workspaces', id);
mkdirSync(workspace, {recursive: true});
git(workspace, 'init', '-q', '--template=');
writeFileSync(path.join(workspace, 'README.md'), 'Baseline\n');
writeFileSync(path.join(workspace, '说明.md'), '原有说明\n');
git(workspace, 'add', '--', 'README.md', '说明.md');
git(workspace, '-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'baseline');
appendFileSync(path.join(workspace, '说明.md'), '中文行\n');

const task = {id, title: 'quotepath fixture', goal: 'exercise chinese filename diff', workspace, mode: 'live', phase: 'paused', events: [], diff: '', test: null};
writeFileSync(path.join(state, 'state.json'), JSON.stringify({task, history: [], settings: null, profiles: [], recentProjects: [], schedules: [], plugins: {swarm: true}}));

const child = spawn(process.execPath, [engine, '--state', state], {stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true});
cleanups.push(async () => {
  if (child.exitCode === null) {
    const done = new Promise((r) => child.once('exit', r));
    child.stdin.end();
    await done;
  }
});
const lines = createInterface({input: child.stdout});
const waiters = new Map();
let seq = 0;
lines.on('line', (line) => {
  const r = JSON.parse(line);
  const pair = waiters.get(r.id);
  if (!pair) return;
  waiters.delete(r.id);
  r.error ? pair[1](new Error(r.error)) : pair[0](r.result);
});
child.on('exit', () => { for (const [, reject] of waiters.values()) reject(new Error('engine exited early')); waiters.clear(); });
const req = (action, payload = {}) => new Promise((resolve, reject) => {
  const reqId = ++seq;
  const timer = setTimeout(() => { waiters.delete(reqId); reject(new Error('timeout waiting for ' + action)); }, 15000);
  waiters.set(reqId, [(v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); }]);
  child.stdin.write(JSON.stringify({id: reqId, action, payload}) + '\n');
});

try {
  await req('diff');
  const status = await req('status');
  const diff = String(status.task?.diff || '');
  assert.ok(diff.length, 'task.diff should not be empty after diff refresh');
  // 1) unescaped +++ line present, no octal-quoted path remains
  assert.ok(diff.includes('+++ b/说明.md'), 'task.diff must contain unescaped +++ b/说明.md; diff head: ' + diff.split('\n').slice(0, 10).join('\n'));
  assert.ok(!diff.includes('\\303'), 'task.diff must not contain octal escapes; diff head: ' + diff.split('\n').slice(0, 10).join('\n'));
  assert.ok(!diff.includes('"b/'), 'task.diff must not contain quoted b/ path');
  // 2) splitPatch extracts the real name
  const names = splitPatch(status.task).map((f) => f.name);
  assert.ok(names.includes('说明.md'), 'splitPatch must extract 说明.md, got: ' + JSON.stringify(names));
  // 3) exported patch contains the unescaped path and applies cleanly
  const exported = await req('export_patch');
  const exportedText = readFileSync(exported.path, 'utf8');
  assert.ok(exportedText.includes('+++ b/说明.md'), 'exported patch must contain unescaped +++ b/说明.md');
  assert.ok(exportedText.includes('中文行'), 'exported patch must contain the added line');
  const fixture = mkdtempSync(path.join(tmpdir(), 'pi-quotepath-apply-'));
  cleanups.push(() => rmSync(fixture, {recursive: true, force: true}));
  git(fixture, 'init', '-q', '--template=');
  writeFileSync(path.join(fixture, '说明.md'), '原有说明\n');
  const check = spawnSync('git', ['-C', fixture, 'apply', '--check', exported.path], {encoding: 'utf8', windowsHide: true});
  assert.equal(check.status, 0, 'git apply --check must pass: ' + check.stderr);
  const apply = spawnSync('git', ['-C', fixture, 'apply', exported.path], {encoding: 'utf8', windowsHide: true});
  assert.equal(apply.status, 0, 'git apply must pass: ' + apply.stderr);
  assert.equal(readFileSync(path.join(fixture, '说明.md'), 'utf8'), '原有说明\n中文行\n');

  console.log('PASS quotepath: task.diff contains +++ b/说明.md unescaped, splitPatch extracts 说明.md, git apply --check passes');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  for (const cleanup of [...cleanups].reverse()) {
    try { await cleanup(); } catch { /* best-effort temp cleanup */ }
  }
}
