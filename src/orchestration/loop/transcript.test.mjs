import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTranscriptLines, validateEventShape, sequenceKey, sameEventSequence,
  computeKRecord, bytesOfEvents,
} from './transcript.mjs';

test('parseTranscriptLines splits NDJSON and rejects garbage lines with line numbers', () => {
  const events = parseTranscriptLines('{"ts":"2026-12-09T10:00:00.000Z","kind":"USER","run_id":"r1","text":"hi","source":"prompt"}\n');
  assert.equal(events.length, 1);
  assert.throws(() => parseTranscriptLines('{"ts":"bad","kind":"USER","run_id":"r1","text":"hi","source":"prompt"}\n'), /ISO-8601/);
  assert.throws(() => parseTranscriptLines('{"ts":"2026-12-09T10:00:00.000Z","kind":"USER","run_id":"r1","text":"hi","source":"prompt"}\nnot json\n'), /line 2/);
});

test('kind-less lines discriminate into tool-call.started / dep.install_output_chunk by shape', () => {
  const started = validateEventShape({
    ts: '2026-12-09T10:00:00.000Z',
    call_id: 'c1',
    parent_message_id: 'p1',
    agent_slug: 'worker',
    sandbox_id: 'sbx-1',
    command: 'pip install numpy',
    timeout_ms: 180000,
  });
  assert.equal(started.ok, true);
  assert.equal(started.kind, 'tool-call.started');

  const chunkEv = validateEventShape({
    ts: '2026-12-09T10:00:00.000Z',
    call_id: 'c1',
    chunk: 'Collecting numpy',
  });
  assert.equal(chunkEv.ok, true);
  assert.equal(chunkEv.kind, 'dep.install_output_chunk');
});

test('output_chunk wire envelope validates against chunk-channel/v1', () => {
  const envelope = validateEventShape({
    ts: '2026-12-09T10:00:00.000Z',
    kind: 'output_chunk',
    channel: 'stdout',
    run_id: 'run-1',
    agent_id: 'worker',
    tool_call_id: 'c1',
    seq: 0,
    payload: 'hello',
    flush: 'line',
  });
  assert.equal(envelope.ok, true);
  assert.equal(validateEventShape({ ...{ ts: '2026-12-09T10:00:00.000Z', kind: 'output_chunk', channel: 'nope' } }).ok, false);
});

test('USER record requires run_id/text and a locked source value (GAP-14)', () => {
  const ok = validateEventShape({ ts: '2026-12-09T10:00:00.000Z', kind: 'USER', run_id: 'r1', text: 'hi', source: 'prompt' });
  assert.equal(ok.ok, true);
  assert.equal(validateEventShape({ ts: '2026-12-09T10:00:00.000Z', kind: 'USER', run_id: 'r1', text: 'hi', source: 'replay' }).ok, false);
  assert.equal(validateEventShape({ ts: '2026-12-09T10:00:00.000Z', kind: 'USER', text: 'hi', source: 'arg' }).ok, false);
});

test('H record pins bump_to_memory_mib=1024', () => {
  const ok = validateEventShape({ ts: '2026-12-09T10:00:00.000Z', kind: 'H_oom', call_id: 'c', parent_message_id: 'p', phase: 'detected', bump_to_memory_mib: 1024 });
  assert.equal(ok.ok, true);
  assert.equal(validateEventShape({ ts: '2026-12-09T10:00:00.000Z', kind: 'H_oom', call_id: 'c', parent_message_id: 'p', phase: 'detected', bump_to_memory_mib: 512 }).ok, false);
});

test('F_result requires ISO started_at and a typed status', () => {
  const ok = validateEventShape({
    ts: '2026-12-09T10:00:00.000Z', kind: 'F_result', call_id: 'c', parent_message_id: 'p',
    agent_slug: 'worker', sandbox_id: 's', command: 'pwd', started_at: '2026-12-09T10:00:00.000Z',
    duration_ms: 1, status: 'pass',
  });
  assert.equal(ok.ok, true);
  assert.equal(validateEventShape({ ts: '2026-12-09T10:00:00.000Z', kind: 'F_result', started_at: '2026-12-09T10:00:00.000Z', status: 'crashed' }).ok, false);
  assert.equal(validateEventShape({ ts: '2026-12-09T10:00:00.000Z', kind: 'F_result', status: 'pass', started_at: 'yesterday' }).ok, false);
});

test('sameEventSequence is order-sensitive and byte-level (AC-15)', () => {
  const a = [{ ts: '2026-12-09T10:00:00.000Z', kind: 'USER', run_id: 'r', text: 'x', source: 'prompt' }];
  const b = [{ ts: '2026-12-09T10:00:00.000Z', kind: 'USER', run_id: 'r', text: 'x', source: 'prompt' }];
  const c = [{ ...a[0], text: 'y' }];
  assert.equal(sameEventSequence(a, b), true);
  assert.equal(sameEventSequence(a, c), false);
  assert.equal(sameEventSequence(a, [a[0], a[0]]), false);
});

test('K record carries transcript_path / format=jsonl / event_count / size_bytes (GAP-12)', () => {
  const events = [{ ts: '2026-12-09T10:00:00.000Z', kind: 'USER', run_id: 'r', text: 'x', source: 'prompt' }];
  const k = computeKRecord({ transcriptPath: '/runs/r1/transcript.jsonl', events });
  assert.equal(k.kind, 'K_transcript');
  assert.equal(k.format, 'jsonl');
  assert.equal(k.event_count, 1);
  assert.equal(k.size_bytes, bytesOfEvents(events));
  assert.ok(k.transcript_path.endsWith('transcript.jsonl'));
});

test('sequenceKey groups events by kind + call/run id', () => {
  assert.equal(sequenceKey({ kind: 'F_result', call_id: 'c1' }), 'F_result#c1#');
  assert.equal(sequenceKey({ kind: 'USER', run_id: 'r1' }), 'USER##r1');
});