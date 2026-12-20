import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const engine = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'engine', 'main.mjs');

async function startAndStatus(args, cwd) {
  const child = spawn(process.execPath, [engine, ...args], {cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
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
    const status = await req('status');
    assert.ok(status && 'task' in status, 'status response should include task');
    return status;
  } finally {
    lines.close();
    if (child.exitCode === null) {
      const done = new Promise((r) => child.once('exit', r));
      child.stdin.end();
      await done;
    }
  }
}

function assertMissingValueFails(extraArgs) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'pi-state-missing-'));
  try {
    const r = spawnSync(process.execPath, [engine, '--state', ...extraArgs], {cwd, encoding: 'utf8', timeout: 8000, windowsHide: true});
    assert.notEqual(r.status, 0, '--state without a value must exit non-zero');
    assert.match(r.stderr || '', /--state/, 'stderr must clearly mention --state');
    assert.equal(existsSync(path.join(cwd, 'workbench-local')), false, 'must not silently fall back to the default directory');
  } finally {
    rmSync(cwd, {recursive: true, force: true});
  }
}

try {
  // 1) No --state: fall back to <cwd>/workbench-local and persist state.json there.
  const cwdDefault = mkdtempSync(path.join(tmpdir(), 'pi-state-default-'));
  try {
    await startAndStatus([], cwdDefault);
    const stateFile = path.join(cwdDefault, 'workbench-local', 'state.json');
    assert.equal(existsSync(stateFile), true, 'state.json should be persisted under <cwd>/workbench-local');
    const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(persisted.task, null);
    assert.deepEqual(persisted.history, []);
  } finally {
    rmSync(cwdDefault, {recursive: true, force: true});
  }

  // 2) --state <dir>: use the given directory.
  const cwdExplicit = mkdtempSync(path.join(tmpdir(), 'pi-state-explicit-cwd-'));
  const customState = path.join(cwdExplicit, 'custom-state');
  try {
    await startAndStatus(['--state', customState], cwdExplicit);
    const stateFile = path.join(customState, 'state.json');
    assert.equal(existsSync(stateFile), true, 'state.json should be persisted under the --state directory');
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).task, null);
    assert.equal(existsSync(path.join(cwdExplicit, 'workbench-local')), false, 'explicit --state must not create the default directory');
  } finally {
    rmSync(cwdExplicit, {recursive: true, force: true});
  }

  // 3) --state with a missing value (end of args, or followed by another flag): fail explicitly.
  assertMissingValueFails([]);
  assertMissingValueFails(['--other']);

  console.log('PASS --state default directory, explicit directory, and missing-value rejection');
} catch (e) {
  console.error(e);
  process.exit(1);
}
