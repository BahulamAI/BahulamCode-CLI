import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createDepRecovery, createOomRecovery, AttemptBudgetExceeded, OOM_PHASES } from './recovery.mjs';

function recorder() {
  const records = [];
  return { records, emit: (fields) => { const record = { ts: new Date().toISOString(), ...fields }; records.push(record); return record; } };
}

test('GAP-07: G record carries attempt N/M and nested dep.install_output_chunk (Q5=B install stage)', async () => {
  const { records, emit } = recorder();
  const chunks = [];
  const recovery = createDepRecovery({
    emitRecord: emit,
    emitDepChunk: (fields) => chunks.push(fields),
    maxAttempts: 3,
  });
  const result = await recovery.runInstall({
    callId: 'c1',
    parentMessageId: 'p1',
    agentSlug: 'worker',
    sandboxId: 'sbx-1',
    attempt: 1,
    installDependencies: async ({ onChunk }) => { onChunk('Collecting numpy...'); },
  });
  assert.equal(result.installed, true);
  assert.equal(records.length, 1);
  const g = records[0];
  assert.equal(g.callId, 'c1');
  assert.equal(g.parentMessageId, 'p1');
  assert.equal(g.maxAttempts, 3);
  assert.equal(g.attempt, 1);
  assert.ok(Number.isInteger(g.durationMs));
  assert.equal(g.depInstallChunk.chunk, 'Collecting numpy...');
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].call_id, 'c1');
});

test('GAP-07: attempt budget is enforced (attempt N/M bounded)', async () => {
  const { emit } = recorder();
  const recovery = createDepRecovery({ emitRecord: emit, emitDepChunk: () => {}, maxAttempts: 2 });
  await assert.rejects(
    () => recovery.runInstall({
      callId: 'c1', parentMessageId: 'p1', agentSlug: 'worker', sandboxId: 's', attempt: 3,
      installDependencies: async () => {},
    }),
    AttemptBudgetExceeded,
  );
});

test('G record still lands when the install itself fails (evidence for capped_retries)', async () => {
  const { records, emit } = recorder();
  const recovery = createDepRecovery({ emitRecord: emit, emitDepChunk: () => {}, maxAttempts: 3 });
  await assert.rejects(
    () => recovery.runInstall({
      callId: 'c2', parentMessageId: 'p2', agentSlug: 'worker', sandboxId: 's', attempt: 2,
      installDependencies: async () => { throw new Error('pip network down'); },
    }),
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].attempt, 2);
});

test('GAP-08: OOM phases flow detected -> bumping -> retrying -> recovered on one-shot bump (512->1024)', () => {
  const { records, emit } = recorder();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-oom-'));
  const recovery = createOomRecovery({ emitRecord: emit, bumpTargetMib: 1024, evidenceDir: tmp });
  const confirm = (outcome) => {
    assert.equal(outcome.terminal, null);
    assert.equal(outcome.bump_to_memory_mib, 1024);
  };
  return (async () => {
    const handle = recovery.handleDetected({
      callId: 'c1',
      parentMessageId: 'p1',
      evidence: { sandbox_id: 'sbx-1', exit_code: 137, stderr_tail_16k: 'Killed' },
      sandbox: { bumpMemory: async ({ memoryMib }) => { assert.equal(memoryMib, 1024); } },
    });
    confirm(await handle);
    assert.equal(recovery.bumpInForce, true);
    recovery.complete({ callId: 'c1', parentMessageId: 'p1' });
    assert.deepEqual(records.map(r => r.phase), ['detected', 'bumping', 'retrying', 'recovered']);
    for (const record of records) {
      assert.equal(record.bump_to_memory_mib, undefined);
      assert.equal(record.callId, 'c1');
    }
  })();
});

test('GAP-08: second OOM beyond the bump fails fast with full evidence (AC-7)', async () => {
  const { records, emit } = recorder();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-oom2-'));
  const recovery = createOomRecovery({ emitRecord: emit, bumpTargetMib: 1024, evidenceDir: tmp });
  await recovery.handleDetected({
    callId: 'c1',
    parentMessageId: 'p1',
    evidence: { sandbox_id: 'sbx-1', exit_code: 137, stderr_tail_16k: 'Killed' },
    sandbox: { bumpMemory: async () => {} },
  });
  const outcome = await recovery.handleDetected({
    callId: 'c1',
    parentMessageId: 'p1',
    evidence: { sandbox_id: 'sbx-1', exit_code: 137, stderr_tail_16k: 'Killed again' },
    sandbox: { bumpMemory: async () => { throw new Error('must not be called'); } },
  });
  assert.equal(outcome.terminal, 'fail_fast_oom');
  assert.ok(outcome.evidence_path.endsWith('oom-evidence.json'));
  assert.ok(fs.existsSync(outcome.evidence_path));
  const phases = records.map(r => r.phase);
  assert.ok(phases.includes('detected'));
  assert.ok(phases.includes('bumping'));
  assert.ok(phases.includes('retrying'));
  assert.equal(phases[phases.length - 1], 'fail_fast');
  const evidence = JSON.parse(fs.readFileSync(outcome.evidence_path, 'utf8'));
  assert.equal(evidence.call_id, 'c1');
  assert.equal(evidence.failed_evidence.exit_code, 137);
});

test('OOM bump failure fails fast with the bump error recorded', async () => {
  const { emit } = recorder();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-oom3-'));
  const recovery = createOomRecovery({ emitRecord: emit, bumpTargetMib: 1024, evidenceDir: tmp });
  const outcome = await recovery.handleDetected({
    callId: 'c1',
    parentMessageId: 'p1',
    evidence: { sandbox_id: 's' },
    sandbox: { bumpMemory: async () => { throw new Error('no memory control'); } },
  });
  assert.equal(outcome.terminal, 'fail_fast_oom');
  assert.equal(outcome.bump_error, 'no memory control');
  assert.ok(fs.existsSync(outcome.evidence_path));
});

test('OOM_PHASES matches the locked H record enum', () => {
  assert.deepEqual(OOM_PHASES, ['detected', 'bumping', 'retrying', 'recovered', 'fail_fast']);
});