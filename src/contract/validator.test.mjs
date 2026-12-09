import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLine, validateTranscriptLines, validateContractDoc, parseTranscriptText } from './index.mjs';

const TS = '2026-12-09T10:00:00.000Z';

function line(kind, extra = {}) {
  return { ts: TS, kind, ...extra };
}

test('valid records of every kind validate with zero errors', () => {
  const lines = [
    line('A_init', { probe_url: 'http://127.0.0.1:8777', peer_token_issued: true }),
    line('orchestrator', { id: 'o1', agent_slug: 'orchestrator', agent_card_url: 'http://127.0.0.1:8777/.well-known/agent-card.json', runtime: 'host-process', transport: 'A2A JSON-RPC', root_kind: 'standalone', access: 'local', sandbox_id: 'sb0' }),
    line('C_agent_card', { skills: [{ id: 's', name: 'S' }], capabilities: { streaming: true, pushNotifications: false, extensions: [] } }),
    line('D_a2a_message', { message_id: 'm1', from_agent: 'a', to_agent: 'b' }),
    line('E_sandbox', { ttl_seconds: 600, image: 'python:3.11-slim', cpu: '1.0', memory_mib: 512 }),
    line('F_result', exampleF()),
    line('G_dep_recovery', { call_id: 'c1', parent_message_id: 'p', max_attempts: 3, attempt: 2 }),
    line('H_oom', { call_id: 'c1', parent_message_id: 'p', phase: 'detected', bump_to_memory_mib: 1024 }),
    line('I_run', { run_id: 'r1', terminal_reason: 'success', cli_deadline_ms: 180000, storage_mode: 'in_memory' }),
    line('J_contract', { run_id: 'r1', file_path: '.bahulam/runs/r1/emission-contract.json', schema_valid: true, validation_errors: [], payload_sha256: 'f'.repeat(64), event_count: 11 }),
    line('K_transcript', { run_id: 'r1', transcript_path: '.bahulam/runs/r1/transcript.jsonl', format: 'jsonl', event_count: 11, size_bytes: 999 }),
    line('USER', { run_id: 'r1', text: 'hi', source: 'prompt' }),
    { ts: TS, kind: 'output_chunk', channel: 'stdout', run_id: 'r1', agent_id: 'a', tool_call_id: 'tc', seq: 0, payload: 'chunk', flush: 'line' },
    { ts: TS, call_id: 'tc', parent_message_id: 'p', agent_slug: 'a', sandbox_id: 'sb', command: 'make test', timeout_ms: 180000 },
    { ts: TS, call_id: 'tc', chunk: 'chunk!' },
  ];
  const { event_count, validation_errors } = validateTranscriptLines(lines);
  assert.equal(event_count, lines.length);
  assert.deepEqual(validation_errors, []);
  for (let i = 0; i < lines.length; i += 1) {
    assert.deepEqual(validateLine(lines[i], i).errors, []);
  }
});

function exampleF(overrides = {}) {
  return {
    call_id: 'c1', parent_message_id: 'p', agent_slug: 'a', sandbox_id: 'sb', command: 'echo hi',
    started_at: TS, duration_ms: 5, status: 'pass', stdout_bytes: 0, stderr_bytes: 0,
    stdout_truncated: false, stderr_truncated: false, stdout_tail_16k: '', stderr_tail_16k: '',
    attempt: 1, bump_to_memory_mib: null, ...overrides,
  };
}

test('invalid enum / missing required / unknown kind / bad ts are reported', () => {
  const r1 = validateLine(line('F_result', exampleF({ status: 'bogus' })), 0);
  assert.ok(r1.errors.some((e) => e.field === 'status'));
  const r2 = validateLine(line('I_run', { run_id: 'r1', terminal_reason: 'nope', cli_deadline_ms: 180000, storage_mode: 'in_memory' }), 1);
  assert.ok(r2.errors.some((e) => e.field === 'terminal_reason'));
  const r3 = validateLine(line('H_oom', { call_id: 'c', parent_message_id: 'p', phase: 'weird' }), 2);
  assert.ok(r3.errors.some((e) => e.field === 'phase'));
  const r4 = validateLine({ ts: 'not-a-date', kind: 'A_init' }, 3);
  assert.ok(r4.errors.some((e) => e.field === 'ts'));
  const r5 = validateLine({ ts: TS, kind: 'Z_mystery' }, 4);
  assert.ok(r5.errors.some((e) => e.rule.startsWith('unknown')));
  const r6 = validateLine(line('B_wrong'), 6);
  assert.ok(r6.errors.some((e) => e.rule.startsWith('unknown')));
});

test('missing required fields are caught (deterministic field order)', () => {
  const { errors } = validateLine(line('F_result', { status: 'pass' }), 0);
  const fields = errors.map((e) => e.field);
  assert.ok(fields.includes('call_id'));
  assert.ok(fields.includes('command'));
  assert.ok(fields.includes('stdout_tail_16k'));
  assert.ok(!fields.includes('exit_code'), 'exit_code is optional');
});

test('D_a2a_message payload_json > 4KiB is rejected', () => {
  const big = 'x'.repeat(4097);
  const { errors } = validateLine(line('D_a2a_message', { payload_json: big }), 0);
  assert.ok(errors.some((e) => e.field === 'payload_json' && e.rule === 'maxBytes:4096'));
  const ok = validateLine(line('D_a2a_message', { payload_json: 'x'.repeat(4096) }), 0);
  assert.deepEqual(ok.errors, []);
});

test('output_chunk wire envelope is validated strictly (channel enum, flush constant)', () => {
  const bad = validateLine({ ts: TS, kind: 'output_chunk', channel: 'stdin', run_id: 'r', agent_id: 'a', tool_call_id: 't', seq: 0, payload: 'x', flush: 'line' }, 0);
  assert.ok(bad.errors.some((e) => e.field === 'channel'));
  const badFlush = validateLine({ ts: TS, kind: 'output_chunk', channel: 'stdout', run_id: 'r', agent_id: 'a', tool_call_id: 't', seq: 0, payload: 'x', flush: 'buffered' }, 0);
  assert.ok(badFlush.errors.some((e) => e.field === 'flush'));
});

test('B_registry_row semantic kind determines the shape; wrong root_kind fails', () => {
  const good = validateLine(line('repository', bRow({ root_kind: 'repository' })), 0);
  assert.deepEqual(good.errors, []);
  assert.equal(good.kind, 'repository');
  const bad = validateLine(line('repository', bRow({ root_kind: 'weird' })), 0);
  assert.ok(bad.errors.some((e) => e.field === 'root_kind'));
  const notB = validateLine(line('standalone', bRow({})), 0);
  assert.ok(notB.errors.some((e) => e.rule.startsWith('unknown')));
});

function bRow(overrides = {}) {
  return {
    id: 'r1', agent_slug: 'web', agent_card_url: 'http://127.0.0.1:8777/.well-known/agent-card.json',
    runtime: 'host-process', transport: 'A2A JSON-RPC', access: 'local', sandbox_id: 'sb1', ...overrides,
  };
}

test('kind-less events are discriminated by field shape', () => {
  const started = validateLine({ ts: TS, call_id: 'c', parent_message_id: 'p', agent_slug: 'a', sandbox_id: 'sb', command: 'make', timeout_ms: 1 }, 0);
  assert.equal(started.kind, 'tool-call.started');
  assert.deepEqual(started.errors, []);
  const chunk = validateLine({ ts: TS, call_id: 'c', chunk: 'x' }, 0);
  assert.equal(chunk.kind, 'dep.install_output_chunk');
  assert.deepEqual(chunk.errors, []);
  const neither = validateLine({ ts: TS, call_id: 'c' }, 0);
  assert.ok(neither.errors.some((e) => e.field === 'kind'));
});

test('validation errors sort deterministically by line index and field', () => {
  const linesSet = [
    line('F_result', exampleF({ status: 'bogus', attempt: -1 })),
    line('I_run', { run_id: 'r1', terminal_reason: 'nope', cli_deadline_ms: 180000, storage_mode: 'in_memory' }),
  ];
  const a = validateTranscriptLines(linesSet).validation_errors;
  const b = validateTranscriptLines(JSON.parse(JSON.stringify(linesSet))).validation_errors;
  assert.deepEqual(a, b);
  assert.ok(a.length >= 2);
  for (const e of a) assert.equal(typeof e.index, 'number');
});

test('parseTranscriptText preserves malformed lines as {parse_error:true}', () => {
  const lines = parseTranscriptText('{"ts":"2026-12-09T10:00:00.000Z","kind":"USER"}\nNOT JSON\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[1].parse_error, true);
});

test('validateContractDoc: schema_valid true only with empty errors', () => {
  const good = {
    ts: TS, kind: 'J_contract', run_id: 'r1',
    file_path: '.bahulam/runs/r1/emission-contract.json',
    schema_valid: true, validation_errors: [], payload_sha256: 'a'.repeat(64), event_count: 4,
  };
  assert.deepEqual(validateContractDoc(good), { schema_valid: true, validation_errors: [] });
  const badHash = { ...good, payload_sha256: 'zz' };
  const r1 = validateContractDoc(badHash);
  assert.equal(r1.schema_valid, false);
  assert.ok(r1.validation_errors.some((e) => e.field === 'payload_sha256'));
  const missing = { ts: TS, kind: 'J_contract' };
  const r2 = validateContractDoc(missing);
  assert.equal(r2.schema_valid, false);
  assert.ok(r2.validation_errors.some((e) => e.field === 'file_path'));
});