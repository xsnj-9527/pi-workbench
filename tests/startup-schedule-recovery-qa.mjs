import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const engine = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'engine', 'main.mjs');
const stateDir = mkdtempSync(path.join(tmpdir(), 'pi-startup-schedule-'));
const child = spawn(process.execPath, [engine, '--state', stateDir], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });

async function startAndStatus() {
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
  child.on('exit', () => { for (const [, reject] of waiters.values()) reject(new Error('engine exited early: ' + stderr)); waiters.clear(); });
  const req = (action, payload = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error('timeout waiting for ' + action)); }, 8000);
    waiters.set(id, [(v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); }]);
    child.stdin.write(JSON.stringify({id, action, payload}) + '\n');
  });
  try {
    return await req('status');
  } finally {
    lines.close();
    if (child.exitCode === null) {
      const done = new Promise((r) => child.once('exit', r));
      child.stdin.end();
      await done;
    }
  }
}

try {
  const scheduledFor = Date.now() - 60_000;
  const taskId = 'startup-recovery-task';
  const workspace = path.join(stateDir, 'workspaces', taskId);
  mkdirSync(workspace, {recursive: true});
  const targetSchedule = {
    id: 'schedule-target',
    title: 'target',
    goal: 'run target',
    dueAt: scheduledFor,
    repeat: 'once',
    mode: 'live',
    enabled: false,
    source: null,
    providerId: null,
    lastRun: {status: 'started', at: scheduledFor, scheduledFor},
  };
  const otherStarted = {
    id: 'schedule-other-started',
    title: 'other started',
    goal: 'other',
    dueAt: scheduledFor - 1000,
    repeat: 'once',
    mode: 'live',
    enabled: false,
    source: null,
    providerId: null,
    lastRun: {status: 'started', at: scheduledFor - 1000, scheduledFor: scheduledFor - 1000},
  };
  const otherCompleted = {
    id: 'schedule-other-completed',
    title: 'other completed',
    goal: 'other2',
    dueAt: scheduledFor - 2000,
    repeat: 'once',
    mode: 'live',
    enabled: false,
    source: null,
    providerId: null,
    lastRun: {status: 'completed', at: scheduledFor - 2000, scheduledFor: scheduledFor - 2000},
  };
  const sameIdDifferentSlot = {
    id: 'schedule-target',
    title: 'same id diff slot (should not exist normally, guard check)',
    goal: 'guard',
    dueAt: scheduledFor + 5000,
    repeat: 'once',
    mode: 'live',
    enabled: false,
    source: null,
    providerId: null,
    lastRun: {status: 'started', at: scheduledFor + 5000, scheduledFor: scheduledFor + 5000},
  };
  // Keep only first three in seed plus guard entry separately verified via recordScheduleResult semantics:
  // Use 3 schedules to represent: target (started), other-started (started), other-completed.
  const seed = {
    task: {
      id: taskId,
      title: 'crashed scheduled task',
      goal: 'run target',
      workspace,
      mode: 'live',
      phase: 'running',
      events: [],
      diff: '',
      test: null,
      schedule: {id: 'schedule-target', scheduledFor},
    },
    history: [],
    settings: null,
    profiles: [],
    recentProjects: [],
    schedules: [targetSchedule, otherStarted, otherCompleted, sameIdDifferentSlot],
    plugins: {swarm: true},
  };
  writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify(seed));

  const status = await startAndStatus();
  assert.equal(status.task.phase, 'paused', 'running task must be paused on startup');

  const byIdAndSlot = (list, id, slot) => list.find((s) => s.id === id && s.lastRun?.scheduledFor === slot);
  const target = byIdAndSlot(status.schedules, 'schedule-target', scheduledFor);
  assert.equal(target?.lastRun.status, 'failed', 'matching schedule lastRun must become failed, got ' + target?.lastRun.status);
  assert.notEqual(target.lastRun.status, 'started', 'must not remain stuck at started');

  const otherS = byIdAndSlot(status.schedules, 'schedule-other-started', scheduledFor - 1000);
  assert.equal(otherS?.lastRun.status, 'started', 'unrelated started schedule must not be touched');
  const otherC = byIdAndSlot(status.schedules, 'schedule-other-completed', scheduledFor - 2000);
  assert.equal(otherC?.lastRun.status, 'completed', 'completed schedule must not be touched');
  const guard = byIdAndSlot(status.schedules, 'schedule-target', scheduledFor + 5000);
  assert.equal(guard?.lastRun.status, 'started', 'same id but different scheduledFor must not be touched');

  // Also verify persisted state on disk matches.
  const persisted = JSON.parse(readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
  assert.equal(persisted.task.phase, 'paused');
  assert.equal(byIdAndSlot(persisted.schedules, 'schedule-target', scheduledFor)?.lastRun.status, 'failed');
  assert.equal(byIdAndSlot(persisted.schedules, 'schedule-other-started', scheduledFor - 1000)?.lastRun.status, 'started');

  console.log('PASS startup recovery: running scheduled task failed, unrelated schedules untouched');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  rmSync(stateDir, {recursive: true, force: true});
}
