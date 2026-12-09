import test from 'node:test';
import assert from 'node:assert/strict';
import { EmissionCore, EventBus, Redactor } from './index.mjs';

const TS = '2026-12-09T10:00:00.000Z';

function coreWithWriter() {
  const lines = [];
  const fakeWriter = {
    write(record) {
      lines.push(JSON.parse(JSON.stringify(record)));
    },
  };
  const core = new EmissionCore({ transcriptWriter: fakeWriter });
  return { core, lines, fakeWriter };
}

test('record emissions carry kind + envelope and reach the bus', () => {
  const { core, lines } = coreWithWriter();
  const seen = [];
  core.on('record', ({ record }) => seen.push(record.kind));
  core.user({ ts: TS, run_id: 'r1', text: 'do the thing' });
  core.init({ ts: TS, probe_url: 'http://127.0.0.1:8777', peer_token_issued: true });
  core.run({ ts: TS, run_id: 'r1', terminal_reason: 'success', task_summary: 'do the thing' });
  assert.deepEqual(seen, ['USER', 'A_init', 'I_run']);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0], { ts: TS, kind: 'USER', run_id: 'r1', text: 'do the thing', source: 'prompt' });
  assert.equal(lines[2].cli_deadline_ms, 180000);
  assert.equal(lines[2].storage_mode, 'in_memory');
  assert.equal(core.eventCount, 3);
});

test('all A-K + USER record kinds emit with locked field names', () => {
  const { core, lines } = coreWithWriter();
  core.user({ ts: TS, run_id: 'r1', text: 't', source: 'arg' });
  core.registryRow({
    ts: TS, id: 'a1', kind: 'repository', agent_slug: 'web', agent_card_url: 'http://127.0.0.1:8777/.well-known/agent-card.json',
    runtime: 'host-process', transport: 'A2A JSON-RPC', root_kind: 'repository', access: 'local', sandbox_id: 'sb1',
    project_root: '/tmp/x', project_hash: 'abc123',
  });
  core.agentCard({ ts: TS, skills: [{ id: 's1', name: 'S1', tags: ['a'] }], capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false } });
  core.a2aMessage({ ts: TS, message_id: 'm1', from_agent: 'orchestrator', to_agent: 'web' });
  core.sandbox({ ts: TS, image: 'python:3.11-slim', cpu: '1.0', memory_mib: 512 });
  core.result({
    ts: TS, call_id: 'c1', parent_message_id: 'pm1', agent_slug: 'web', sandbox_id: 'sb1', command: 'echo hi',
    started_at: TS, duration_ms: 12, status: 'pass', stdout_bytes: 3, stderr_bytes: 0,
    stdout_truncated: false, stderr_truncated: false, stdout_tail_16k: 'hi', stderr_tail_16k: '', attempt: 1,
  });
  core.depRecovery({ ts: TS, call_id: 'c1', parent_message_id: 'pm1', max_attempts: 3, attempt: 2, chunk: { ts: TS, call_id: 'c1', chunk: 'pip...' } });
  core.oom({ ts: TS, call_id: 'c1', parent_message_id: 'pm1', phase: 'bumping' });
  core.run({ ts: TS, run_id: 'r1', terminal_reason: 'success' });
  core.contractJ({ ts: TS, run_id: 'r1', file_path: '.bahulam/runs/r1/emission-contract.json', schema_valid: true, validation_errors: [], payload_sha256: 'a'.repeat(64), event_count: 12 });
  core.transcriptK({ ts: TS, run_id: 'r1', transcript_path: '.bahulam/runs/r1/transcript.jsonl', format: 'jsonl', event_count: 12, size_bytes: 1234 });
  assert.equal(lines.length, 11);
  assert.equal(lines[1].kind, 'repository');
  assert.equal(lines[2].kind, 'C_agent_card');
  assert.equal(lines[2].skills[0].id, 's1');
  assert.equal(lines[4].ttl_seconds, 600);
  assert.equal(lines[5].bump_to_memory_mib, null);
  assert.deepEqual(lines[6]['dep.install_output_chunk'].chunk, 'pip...');
  assert.equal(lines[7].bump_to_memory_mib, 1024);
  assert.equal(lines[8].kind, 'I_run');
  assert.equal(lines[9].kind, 'J_contract');
  assert.equal(lines[10].format, 'jsonl');
});

test('tool-call.started event shape is the locked (F-pre) shape', () => {
  const { core, lines } = coreWithWriter();
  const started = core.toolCallStarted({
    ts: TS, call_id: 'c1', parent_message_id: 'pm1', agent_slug: 'web',
    sandbox_id: 'sb1', command: 'make test',
  });
  assert.equal(started.timeout_ms, 180000);
  assert.deepEqual(Object.keys(lines[0]), ['ts', 'call_id', 'parent_message_id', 'agent_slug', 'sandbox_id', 'command', 'timeout_ms']);
});

test('output_chunk passthrough: transcript keeps the full wire envelope, bus gets the derived event', () => {
  const { core, lines } = coreWithWriter();
  const derivations = [];
  core.on('tool-call.output_chunk', (ev) => derivations.push(ev));
  const line = core.toolCallOutputChunk({
    ts: TS, channel: 'stdout', run_id: 'r1', agent_id: 'web', tool_call_id: 'tc1', seq: 3, payload: 'hello',
  });
  assert.deepEqual(Object.keys(line), ['ts', 'kind', 'channel', 'run_id', 'agent_id', 'tool_call_id', 'seq', 'payload', 'flush']);
  assert.equal(line.flush, 'line');
  assert.equal(line.kind, 'output_chunk');
  assert.deepEqual(derivations[0], { ts: TS, call_id: 'tc1', stream: 'stdout', chunk: 'hello' });
});

test('depInstallOutputChunk emits the locked {ts, call_id, chunk} shape', () => {
  const { core, lines } = coreWithWriter();
  core.depInstallOutputChunk({ ts: TS, call_id: 'c1', chunk: 'Storing debug wheels...' });
  assert.deepEqual(Object.keys(lines[0]), ['ts', 'call_id', 'chunk']);
});

test('AC-B5: credentials never reach the emitted record (zero-credentials)', () => {
  const secretToken = 'test-peer-token-VALUE-9f8f';
  const redactor = new Redactor({ values: [{ value: secretToken, label: 'peer' }] });
  const local = [];
  const core2 = new EmissionCore({ redactor, transcriptWriter: { write: (r) => local.push(r) } });
  core2.result({
    ts: TS, call_id: 'c1', parent_message_id: 'pm1', agent_slug: 'web', sandbox_id: 'sb1',
    command: `curl -H 'x-bahulam-local-token: ${secretToken}' http://127.0.0.1:8777`,
    started_at: TS, duration_ms: 1, status: 'pass', stdout_bytes: 0, stderr_bytes: 0,
    stdout_truncated: false, stderr_truncated: false, stdout_tail_16k: '', stderr_tail_16k: '', attempt: 1,
  });
  const serialized = JSON.stringify(local[0]);
  assert.ok(!serialized.includes(secretToken), 'exact token leaked');
  assert.ok(!serialized.includes('x-bahulam-local-token: test'), 'header form leaked');
  assert.ok(serialized.includes('<redacted>'));
  assert.equal(core2.eventCount, 1);
});

test('listener errors never propagate to emitters', () => {
  const bus = new EventBus();
  const core = new EmissionCore({ bus });
  const errs = [];
  bus.on('error', (err) => errs.push(err));
  bus.on('record', () => {
    throw new Error('listener exploded');
  });
  assert.doesNotThrow(() => core.user({ ts: TS, run_id: 'r1', text: 'hi' }));
  assert.equal(errs.length, 1);
});

test('EventBus off/removeAllListeners/listenerCount behave', () => {
  const bus = new EventBus();
  const fn = () => {};
  bus.on('x', fn);
  assert.equal(bus.listenerCount('x'), 1);
  bus.off('x', fn);
  assert.equal(bus.listenerCount('x'), 0);
  bus.on('x', fn);
  bus.removeAllListeners();
  assert.equal(bus.listenerCount('x'), 0);
});