import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const engine = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'engine', 'main.mjs');
const cleanups = [];
let script = [];
let captured = [];
let activeWorkspace = null;
let observedAfterRefused = null;
let observedAfterSave = null;

const LIMIT = 24000;
const BIG_LENGTH = 30000;
const bigOriginal = 'A'.repeat(LIMIT) + 'END-OF-FILE-MARKER\n' + 'B'.repeat(BIG_LENGTH - LIMIT - 'END-OF-FILE-MARKER\n'.length);
const bigReplacement = 'NEW-FULL-CONTENT\n' + 'C'.repeat(30000);
const smallOriginal = 'small baseline\n';
const smallReplacement = 'small updated\n';
const exactOriginal = 'E'.repeat(LIMIT);
const exactReplacement = 'exact-length replacement\n';
assert.equal(bigOriginal.length, BIG_LENGTH);

// Scripted mock provider: each entry is invoked with the 1-based request
// number and returns the assistant delta for that turn.
const mock = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404, {'content-type': 'application/json'});
    res.end('{}');
    return;
  }
  const body = JSON.parse(raw);
  captured.push(body);
  const n = captured.length;
  if (n === 3 && activeWorkspace) observedAfterRefused = readFileSync(path.join(activeWorkspace, 'big.md'), 'utf8');
  if (n === 5 && activeWorkspace) observedAfterSave = readFileSync(path.join(activeWorkspace, 'big.md'), 'utf8');
  const delta = script[n - 1] ? script[n - 1](n) : {role: 'assistant', content: '截断回归测试已完成。'};
  const packet = (d, finish) => JSON.stringify({id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{index: 0, delta: d, finish_reason: finish}]});
  const toolCall = delta.tool_calls ? 'tool_calls' : 'stop';
  res.writeHead(200, {'content-type': 'text/event-stream'});
  res.end('data: ' + packet(delta, null) + '\n\n' + 'data: ' + packet({}, toolCall) + '\n\n' + 'data: [DONE]\n\n');
});

function git(repo, ...args) {
  const r = spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8', windowsHide: true});
  assert.equal(r.status, 0, r.stderr);
}

function seedTask() {
  const state = mkdtempSync(path.join(tmpdir(), 'pi-read-trunc-state-'));
  cleanups.push(() => rmSync(state, {recursive: true, force: true}));
  const id = 'read-truncation-task';
  const workspace = path.join(state, 'workspaces', id);
  mkdirSync(workspace, {recursive: true});
  git(workspace, 'init', '-q', '--template=');
  writeFileSync(path.join(workspace, 'README.md'), 'Baseline\n');
  writeFileSync(path.join(workspace, 'big.md'), bigOriginal);
  writeFileSync(path.join(workspace, 'small.md'), smallOriginal);
  writeFileSync(path.join(workspace, 'exact.md'), exactOriginal);
  git(workspace, 'add', '--', '.');
  git(workspace, '-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'baseline');
  const baseURL = 'http://127.0.0.1:' + mock.address().port + '/v1';
  const settings = {provider: 'local-mock', model: 'test-model', baseURL, id: createHash('sha256').update(baseURL + '\0test-model').digest('hex').slice(0, 32)};
  const task = {id, title: 'read truncation fixture', goal: 'exercise read_text truncation guard', workspace, mode: 'live', phase: 'paused', events: [], diff: '', test: null, providerId: settings.id, providerModel: settings.model};
  writeFileSync(path.join(state, 'state.json'), JSON.stringify({task, history: [], settings, profiles: [settings], recentProjects: [], schedules: [], plugins: {swarm: true}}));
  return {state, workspace, settings};
}

async function runScenario(turns) {
  script = turns;
  captured = [];
  observedAfterRefused = null;
  observedAfterSave = null;
  const seeded = seedTask();
  activeWorkspace = seeded.workspace;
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
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error('timeout waiting for ' + action)); }, 20000);
    waiters.set(id, [(v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); }]);
    child.stdin.write(JSON.stringify({id, action, payload}) + '\n');
  });
  await req('restore_key', {id: seeded.settings.id, apiKey: 'test-key'});
  await req('resume');
  let status;
  for (let i = 0; i < 250; i++) {
    status = await req('status');
    if (status.task?.phase !== 'running') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(status.task?.phase, 'review', 'task must finish in review, events: ' + JSON.stringify(status.task?.events));
  return {...seeded, status};
}

const toolCall = (n, name, args) => ({role: 'assistant', tool_calls: [{index: 0, id: 'call_' + n, type: 'function', function: {name, arguments: JSON.stringify(args)}}]});
const toolResults = (requestIndex) => (captured[requestIndex]?.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content));

try {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));

  // Scenario A: a 30000-character file is read in two segments; a blind
  // whole-file overwrite after only the first segment is refused, and the
  // overwrite succeeds once the final segment has been read.
  const a = await runScenario([
    (n) => toolCall(n, 'read_text', {path: 'big.md'}),
    // Blind overwrite attempt based only on the truncated first segment.
    (n) => toolCall(n, 'save_text', {path: 'big.md', text: bigOriginal.slice(0, LIMIT)}),
    (n) => toolCall(n, 'read_text', {path: 'big.md', offset: LIMIT}),
    (n) => toolCall(n, 'save_text', {path: 'big.md', text: bigReplacement}),
    (n) => toolCall(n, 'read_text', {path: 'small.md'}),
    (n) => toolCall(n, 'save_text', {path: 'small.md', text: smallReplacement}),
  ]);

  const req2 = toolResults(1);
  assert.equal(req2.length, 1, 'first read_text must produce one tool result');
  assert.ok(req2[0].startsWith('A'.repeat(1000)), 'first segment must start with the file head');
  assert.ok(req2[0].includes('A'.repeat(LIMIT)), 'first segment must contain all 24000 leading characters');
  assert.ok(!req2[0].includes('END-OF-FILE-MARKER'), 'truncated first segment must not contain the tail');
  assert.match(req2[0], /TRUNCATED/, 'oversized read must carry an explicit truncation notice');
  assert.ok(req2[0].includes(String(BIG_LENGTH)), 'truncation notice must state the total character count');
  assert.ok(req2[0].includes('offset=24000'), 'truncation notice must give the next offset to read');

  const req3 = toolResults(2);
  assert.equal(req3.length, 2, 'second request must carry both tool results');
  assert.match(req3[1], /Refusing to overwrite big\.md/, 'blind overwrite of a partially read oversized file must be refused');
  assert.equal(observedAfterRefused, bigOriginal, 'refused overwrite must leave the file byte-identical on disk');

  const req4 = toolResults(3);
  assert.ok(req4[2].includes('END-OF-FILE-MARKER'), 'second segment must contain the tail marker');
  assert.ok(req4[2].includes('END OF FILE'), 'final segment must be marked as the end of the file');
  assert.ok(!req4[2].includes('TRUNCATED'), 'final segment must not be marked truncated');

  const req5 = toolResults(4);
  assert.match(req5[3], /Saved in work copy\./, 'overwrite after reading every segment must succeed');
  assert.equal(observedAfterSave, bigReplacement, 'successful overwrite must replace the whole file');

  const req6 = toolResults(5);
  assert.equal(req6[4], smallOriginal, 'a file within the limit must be returned exactly, with no notice');
  const req7 = toolResults(6);
  assert.match(req7[5], /Saved in work copy\./, 'a file within the limit must stay overwritable without segmented reads');
  assert.equal(readFileSync(path.join(a.workspace, 'small.md'), 'utf8'), smallReplacement);
  assert.equal(captured.length, 7, 'scenario A must take exactly seven provider requests');

  // Scenario B: a file of exactly 24000 characters reads back exactly (no
  // truncation notice) and remains overwritable; a never-read small new
  // file can also be saved.
  const b = await runScenario([
    (n) => toolCall(n, 'read_text', {path: 'exact.md'}),
    (n) => toolCall(n, 'save_text', {path: 'exact.md', text: exactReplacement}),
    (n) => toolCall(n, 'save_text', {path: 'tiny.md', text: 'created blind\n'}),
  ]);

  const bReq2 = toolResults(1);
  assert.equal(bReq2[0], exactOriginal, 'exactly 24000 characters must be returned exactly, with no notice');
  const bReq3 = toolResults(2);
  assert.match(bReq3[1], /Saved in work copy\./, 'an exactly-24000-character file must stay overwritable');
  const bReq4 = toolResults(3);
  assert.match(bReq4[2], /Saved in work copy\./, 'creating a small never-read file must succeed');
  assert.equal(readFileSync(path.join(b.workspace, 'exact.md'), 'utf8'), exactReplacement);
  assert.equal(readFileSync(path.join(b.workspace, 'tiny.md'), 'utf8'), 'created blind\n');

  console.log('PASS oversized read_text is segmented with an explicit TRUNCATED notice; blind overwrite refused without touching disk; segmented overwrite, exactly-24000-char and small files unchanged');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  for (const cleanup of [...cleanups].reverse()) {
    try { await cleanup(); } catch { /* best-effort temp cleanup */ }
  }
  await new Promise((r) => mock.close(r));
}
