import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createTeardownManager } from './teardown.mjs';

function fakeKill() {
  const calls = [];
  return {
    calls,
    killPid: async (pid, signal) => {
      calls.push({ pid, signal });
    },
  };
}

test('teardown registers serve processes, SIGTERMs then SIGKILLs failures, and records evidence (AC-B3)', async () => {
  const { calls, killPid } = fakeKill();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-teardown-'));
  const composeCalls = [];
  const manager = createTeardownManager({
    composeFile: '/nonexistent/docker-compose.yml',
    killPid,
    execCompose: async () => {
      composeCalls.push('down');
      return { attempted: true, ok: true, exitCode: 0, error: null };
    },
  });
  manager.registerServeProcess({ pid: 111 }, { runId: 'run-1', port: 8777, agent: 'orchestrator' });
  manager.registerServeProcess({ pid: 222 }, { runId: 'run-1', port: 29101, agent: 'worker' });
  const evidence = await manager.teardown({ reason: 'success', runId: 'run-1', evidenceDir: tmp });
  assert.equal(composeCalls.length, 1);
  assert.deepEqual(calls.map(c => c.signal), ['SIGTERM', 'SIGTERM']);
  assert.equal(evidence.teardown.serves_total, 2);
  assert.equal(evidence.teardown.serves_killed, 2);
  assert.equal(evidence.teardown.compose.down, true);
  assert.equal(evidence.teardown.reason, 'success');
  assert.equal(evidence.teardown.run_id, 'run-1');
  assert.ok(fs.existsSync(path.join(tmp, 'teardown-evidence.json')));
  const written = JSON.parse(fs.readFileSync(path.join(tmp, 'teardown-evidence.json'), 'utf8'));
  assert.equal(written.teardown.serves_total, 2);
});

test('teardown is idempotent — the second call returns the same evidence object', async () => {
  const manager = createTeardownManager({
    killPid: async () => {},
    execCompose: async () => ({ attempted: true, ok: true, exitCode: 0 }),
  });
  const first = await manager.teardown({ reason: 'owner_abort' });
  const second = await manager.teardown({ reason: 'owner_abort' });
  assert.equal(first, second);
});

test('SIGKILL is attempted only when SIGTERM fails', async () => {
  const calls = [];
  const manager = createTeardownManager({
    killPid: async (pid, signal) => {
      calls.push(signal);
      if (signal === 'SIGTERM') throw new Error('no permission');
    },
    execCompose: async () => ({ attempted: true, ok: true, exitCode: 0 }),
  });
  manager.registerServeProcess({ pid: 333 });
  const evidence = await manager.teardown({ reason: 'fail_fast_oom' });
  assert.deepEqual(calls, ['SIGTERM', 'SIGKILL']);
  assert.equal(evidence.teardown.serves[0].term_ok, false);
  assert.equal(evidence.teardown.serves[0].kill_ok, true);
});

test('compose-down failure is recorded but never aborts the teardown', async () => {
  const manager = createTeardownManager({
    composeFile: '/x/docker-compose.yml',
    killPid: async () => {},
    execCompose: async () => { throw new Error('docker daemon gone'); },
  });
  manager.registerServeProcess({ pid: 444 });
  const evidence = await manager.teardown({ reason: 'hard_exit' });
  assert.equal(evidence.teardown.compose.down, false);
  assert.ok(evidence.teardown.compose.error.includes('docker daemon gone'));
  assert.equal(evidence.teardown.serves_killed, 1);
});