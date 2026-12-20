import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const engine = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'engine', 'main.mjs');
const cleanups = [];
let activeTool = null, requestCount = 0;

// Mock provider: first request asks the engine to save_text to the scenario
// path; any later request finishes the turn.
const mock = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.url !== '/v1/chat/completions' || !activeTool) {
    res.writeHead(404, {'content-type': 'application/json'});
    res.end('{}');
    return;
  }
  requestCount++;
  const delta = requestCount === 1
    ? {role: 'assistant', tool_calls: [{index: 0, id: 'call_1', type: 'function', function: {name: 'save_text', arguments: JSON.stringify(activeTool)}}]}
    : {role: 'assistant', content: '完成。'};
  const packet = (d, finish) => JSON.stringify({id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{index: 0, delta: d, finish_reason: finish}]});
  res.writeHead(200, {'content-type': 'text/event-stream'});
  res.end('data: ' + packet(delta, null) + '\n\n' + 'data: ' + packet({}, 'stop') + '\n\n' + 'data: [DONE]\n\n');
});

function git(repo, ...args) {
  const r = spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8', windowsHide: true});
  assert.equal(r.status, 0, r.stderr);
}

// Seed a paused live task that resumes through the mock provider.
function seedTask() {
  const state = mkdtempSync(path.join(tmpdir(), 'pi-filepath-state-'));
  cleanups.push(() => rmSync(state, {recursive: true, force: true}));
  const id = 'file-path-task';
  const workspace = path.join(state, 'workspaces', id);
  mkdirSync(workspace, {recursive: true});
  git(workspace, 'init', '-q', '--template=');
  writeFileSync(path.join(workspace, 'README.md'), 'Baseline\n');
  git(workspace, 'add', '--', 'README.md');
  git(workspace, '-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'baseline');
  const baseURL = 'http://127.0.0.1:' + mock.address().port + '/v1';
  const settings = {provider: 'local-mock', model: 'test-model', baseURL, id: createHash('sha256').update(baseURL + '\0test-model').digest('hex').slice(0, 32)};
  const task = {id, title: 'file path fixture', goal: 'exercise file()', workspace, mode: 'live', phase: 'paused', events: [], diff: '', test: null, providerId: settings.id, providerModel: settings.model};
  writeFileSync(path.join(state, 'state.json'), JSON.stringify({task, history: [], settings, profiles: [settings], recentProjects: [], schedules: [], plugins: {swarm: true}}));
  return {state, workspace, settings};
}

async function runScenario(tool, setup) {
  activeTool = tool;
  requestCount = 0;
  const seeded = seedTask();
  if (setup) setup(seeded.workspace);
  const child = spawn(process.execPath, [engine, '--state', seeded.state], {stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true});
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
    const id = ++seq;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error('timeout waiting for ' + action)); }, 15000);
    waiters.set(id, [(v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); }]);
    child.stdin.write(JSON.stringify({id, action, payload}) + '\n');
  });
  await req('restore_key', {id: seeded.settings.id, apiKey: 'test-key'});
  await req('resume');
  let status;
  for (let i = 0; i < 200; i++) {
    status = await req('status');
    if (status.task?.phase !== 'running') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.notEqual(status.task?.phase, 'running', 'task must settle after the write attempt');
  return {...seeded, status};
}

try {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));

  // Scenario 1: writing into a not-yet-existing subdirectory must succeed,
  // creating the directories, and the new file must show up in git diff.
  const nested = await runScenario({path: 'nested/new/note.md', text: 'nested hello\n'});
  const written = path.join(nested.workspace, 'nested', 'new', 'note.md');
  assert.equal(existsSync(written), true, 'nested/new/note.md should be created inside the work copy');
  assert.equal(readFileSync(written, 'utf8'), 'nested hello\n');
  assert.match(nested.status.task.diff, /nested\/new\/note\.md/, 'new nested file must appear in git diff');
  assert.match(nested.status.task.diff, /\+nested hello/);

  // Scenario 2: a dangling symlink must be rejected and the external target
  // must not be created through the link.
  if (process.platform !== 'win32') {
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'pi-filepath-outside-'));
    cleanups.push(() => rmSync(outsideDir, {recursive: true, force: true}));
    const externalTarget = path.join(outsideDir, 'outside.md');
    const evil = await runScenario({path: 'evil.md', text: 'pwned\n'}, (workspace) => symlinkSync(externalTarget, path.join(workspace, 'evil.md')));
    assert.equal(existsSync(externalTarget), false, 'dangling symlink write must not create the external target');
    assert.equal(lstatSync(path.join(evil.workspace, 'evil.md')).isSymbolicLink(), true, 'the symlink itself must remain untouched');
  }

  console.log('PASS nested/new/note.md write appears in diff; dangling symlink rejected without creating external target');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  for (const cleanup of [...cleanups].reverse()) {
    try { await cleanup(); } catch { /* best-effort temp cleanup */ }
  }
  await new Promise((r) => mock.close(r));
}
