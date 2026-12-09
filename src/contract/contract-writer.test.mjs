import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  EmissionCore,
  Redactor,
} from '../events/index.mjs';
import {
  TranscriptWriter,
  finalizeRunArtifacts,
  validateContractDoc,
  readEmissionContract,
  runArtifactPaths,
  canonicalJson,
  payloadSha256,
} from './index.mjs';

const TS = '2026-12-09T10:00:00.000Z';

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'axb-runs-'));
  const prev = process.env.BAHULAM_HOME;
  process.env.BAHULAM_HOME = home;
  return {
    home,
    restore() {
      if (prev === undefined) delete process.env.BAHULAM_HOME;
      else process.env.BAHULAM_HOME = prev;
    },
  };
}

function emitRepresentativeRun(core, runId) {
  core.init({ ts: TS, probe_url: 'http://127.0.0.1:8777', probe_http_status: 200, peer_token_issued: true, agents_started_count: 2, agents_total_count: 2 });
  core.registryRow({ ts: TS, id: 'r1', kind: 'repository', agent_slug: 'web', agent_card_url: 'http://127.0.0.1:8777/.well-known/agent-card.json', runtime: 'host-process', transport: 'A2A JSON-RPC', root_kind: 'repository', access: 'local', sandbox_id: 'sb1' });
  core.user({ ts: TS, run_id: runId, text: 'explain and run the sample', source: 'prompt' });
  core.toolCallStarted({ ts: TS, call_id: 'c1', parent_message_id: 'pm1', agent_slug: 'web', sandbox_id: 'sb1', command: 'python sample.py' });
  core.toolCallOutputChunk({ ts: TS, channel: 'stdout', run_id: runId, agent_id: 'web', tool_call_id: 'c1', seq: 0, payload: 'chunk one' });
  core.toolCallOutputChunk({ ts: TS, channel: 'stderr', run_id: runId, agent_id: 'web', tool_call_id: 'c1', seq: 1, payload: 'chunk two' });
  core.result({ ts: TS, call_id: 'c1', parent_message_id: 'pm1', agent_slug: 'web', sandbox_id: 'sb1', command: 'python sample.py', started_at: TS, duration_ms: 42, exit_code: 0, status: 'pass', stdout_bytes: 12, stderr_bytes: 9, stdout_truncated: false, stderr_truncated: false, stdout_tail_16k: 'chunk one', stderr_tail_16k: 'chunk two', attempt: 1, bump_to_memory_mib: null });
  core.sandbox({ ts: TS, active_call_id: 'c1', ttl_seconds: 600, image: 'python:3.11-slim', cpu: '1.0', memory_mib: 512 });
  core.run({ ts: TS, run_id: runId, terminal_reason: 'success', exit_code: 0, cli_deadline_ms: 180000, storage_mode: 'in_memory', task_summary: 'explain and run the sample' });
}

test('finalizeRunArtifacts writes J + K completion: schema_valid true, exact counts, atomic contract', () => {
  const env = setup();
  try {
    const runId = 'run-0001';
    const { transcriptPath, emissionContractPath } = runArtifactPaths(runId);
    assert.ok(transcriptPath.endsWith(path.join('runs', runId, 'transcript.jsonl')));
    assert.ok(emissionContractPath.endsWith(path.join('runs', runId, 'emission-contract.json')));
    const writer = new TranscriptWriter(transcriptPath);
    const core = new EmissionCore({ transcriptWriter: writer, redactor: new Redactor() });
    emitRepresentativeRun(core, runId);
    const before = core.eventCount;
    assert.equal(before, 9);

    const { j, k, eventCount, fullValidation } = finalizeRunArtifacts({ runId, emissionCore: core, transcriptWriter: writer, ts: TS });

    assert.equal(core.eventCount, 11);
    const lines = fs.readFileSync(transcriptPath, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 11);
    const lastJ = JSON.parse(lines[9]);
    const lastK = JSON.parse(lines[10]);
    assert.equal(lastJ.kind, 'J_contract');
    assert.equal(lastK.kind, 'K_transcript');

    assert.equal(j.kind, 'J_contract');
    assert.equal(j.schema_valid, true);
    assert.deepEqual(j.validation_errors, []);
    assert.equal(j.event_count, eventCount);
    assert.equal(eventCount, 11);
    assert.match(j.payload_sha256, /^[0-9a-f]{64}$/);
    assert.equal(j.file_path, '.bahulam/runs/run-0001/emission-contract.json');

    assert.equal(k.format, 'jsonl');
    assert.equal(k.event_count, 11);
    assert.equal(k.size_bytes, fs.statSync(transcriptPath).size);
    assert.equal(k.transcript_path, '.bahulam/runs/run-0001/transcript.jsonl');

    const onDisk = readEmissionContract(runId);
    assert.deepEqual(onDisk, j);
    assert.equal(canonicalJson(onDisk), canonicalJson(j));
    const docCheck = validateContractDoc(onDisk);
    assert.equal(docCheck.schema_valid, true);
    assert.deepEqual(docCheck.validation_errors, []);

    assert.deepEqual(fullValidation.validation_errors, []);
    assert.equal(fullValidation.event_count, 11);
    assert.equal(fs.existsSync(emissionContractPath), true);
    const tmpFiles = fs.readdirSync(path.dirname(emissionContractPath)).filter((f) => f.includes('.tmp-'));
    assert.deepEqual(tmpFiles, [], 'atomic tmp file must not linger');
  } finally {
    env.restore();
  }
});

test('AC-13: identical inputs finalize to an identical payload_sha256 and byte-identical contract', () => {
  const makeRun = () => {
    const env = setup();
    try {
      const runId = 'run-fixed';
      const { transcriptPath, emissionContractPath } = runArtifactPaths(runId);
      const writer = new TranscriptWriter(transcriptPath);
      const core = new EmissionCore({ transcriptWriter: writer });
      emitRepresentativeRun(core, runId);
      const { j } = finalizeRunArtifacts({ runId, emissionCore: core, transcriptWriter: writer, ts: TS });
      return { j, contract: fs.readFileSync(emissionContractPath, 'utf8') };
    } finally {
      env.restore();
    }
  };
  const a = makeRun();
  const b = makeRun();
  assert.equal(a.j.payload_sha256, b.j.payload_sha256);
  assert.equal(canonicalJson(a.j), canonicalJson(b.j));
  assert.equal(a.contract, b.contract);
});

test('payload_sha256 covers the whole J document (tamper detection)', () => {
  const doc = {
    ts: TS, kind: 'J_contract', run_id: 'r1', file_path: 'p', schema_valid: true,
    validation_errors: [], payload_sha256: '', event_count: 3,
  };
  const h = payloadSha256(doc);
  assert.equal(h.length, 64);
  const tamperedField = { ...doc, event_count: 4, payload_sha256: '' };
  assert.notEqual(payloadSha256(tamperedField), h);
  const tamperedErrors = { ...doc, validation_errors: [{ index: 0, type: 'x', field: 'y', rule: 'z' }], payload_sha256: '' };
  assert.notEqual(payloadSha256(tamperedErrors), h);
});

test('invalid transcript content yields schema_valid:false with deterministic errors', () => {
  const env = setup();
  try {
    const runId = 'run-bad';
    const { transcriptPath } = runArtifactPaths(runId);
    const writer = new TranscriptWriter(transcriptPath);
    const core = new EmissionCore({ transcriptWriter: writer });
    core.user({ ts: TS, run_id: runId, text: 'x' });
    core.run({ ts: TS, run_id: runId, terminal_reason: 'bogus_reason' });
    const { j, fullValidation } = finalizeRunArtifacts({ runId, emissionCore: core, transcriptWriter: writer, ts: TS });
    assert.equal(j.schema_valid, false);
    assert.ok(j.validation_errors.length >= 1);
    assert.ok(j.validation_errors.some((e) => e.field === 'terminal_reason'));
    assert.ok(fullValidation.validation_errors.length >= j.validation_errors.length);
    const onDisk = readEmissionContract(runId);
    assert.equal(onDisk.schema_valid, false);
    assert.match(onDisk.payload_sha256, /^[0-9a-f]{64}$/);
  } finally {
    env.restore();
  }
});