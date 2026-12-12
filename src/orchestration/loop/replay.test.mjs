import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { replayVerb, parseReplayArgs } from './replay.mjs';

function writeTranscript(events) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-replay-'));
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  return transcriptPath;
}

const USER = { ts: '2026-12-09T10:00:00.000Z', kind: 'USER', run_id: 'r1', text: 'hello', source: 'prompt' };
const STARTED = { ts: '2026-12-09T10:00:01.000Z', call_id: 'c1', parent_message_id: 'p1', agent_slug: 'worker', sandbox_id: 'sbx-1', command: 'hello', timeout_ms: 180000 };
const F = {
  ts: '2026-12-09T10:00:02.000Z', kind: 'F_result', call_id: 'c1', parent_message_id: 'p1',
  agent_slug: 'worker', sandbox_id: 'sbx-1', command: 'hello', started_at: '2026-12-09T10:00:01.000Z',
  duration_ms: 900, exit_code: 0, status: 'pass', stdout_bytes: 2, stderr_bytes: 0,
  stdout_truncated: false, stderr_truncated: false, stdout_tail_16k: 'ok', stderr_tail_16k: '',
  attempt: 1, bump_to_memory_mib: null,
};
const I = { ts: '2026-12-09T10:00:03.000Z', kind: 'I_run', run_id: 'r1', terminal_reason: 'success', exit_code: 0, cli_deadline_ms: 180000, storage_mode: 'in_memory', task_summary: 'hello' };
const K = { ts: '2026-12-09T10:00:03.100Z', kind: 'K_transcript', transcript_path: 'transcript.jsonl', format: 'jsonl', event_count: 5 };

test('replay re-renders an identical event sequence through the render pipeline (AC-15)', async () => {
  const transcriptPath = writeTranscript([USER, STARTED, F, I, K]);
  const out = [];
  const err = [];
  const io = {
    isTTY: false,
    out: { write: (text) => out.push(String(text)) },
    err: { write: (text) => err.push(String(text)) },
  };
  const code = await replayVerb([transcriptPath, '--json'], io);
  assert.equal(code, 0);
  const jsonLine = out.find(line => line.trim().startsWith('{'));
  const summary = JSON.parse(jsonLine);
  assert.equal(summary.event_count, 5);
  assert.equal(summary.identical_event_sequence, true);
  assert.equal(summary.pipeline_stable, true);
  assert.equal(summary.strict, true);
});

test('replay of a missing transcript exits 2', async () => {
  const io = { isTTY: false, out: { write() {} }, err: { write() {} } };
  const code = await replayVerb(['/nonexistent/transcript.jsonl'], io);
  assert.equal(code, 2);
});

test('replay resolves the relative artifact path printed by run', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-replay-home-'));
  const oldHome = process.env.BAHULAM_HOME;
  const runDir = path.join(home, 'runs', 'r1');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'transcript.jsonl'), [USER, STARTED, F, I, K].map(event => JSON.stringify(event)).join('\n') + '\n');
  process.env.BAHULAM_HOME = home;
  const out = [];
  const io = { isTTY: false, out: { write: text => out.push(String(text)) }, err: { write() {} } };
  try {
    assert.equal(await replayVerb(['.bahulam/runs/r1/transcript.jsonl', '--plain', '--json'], io), 0);
    assert.equal(JSON.parse(out.at(-1)).transcript_path, path.join(runDir, 'transcript.jsonl'));
  } finally {
    if (oldHome === undefined) delete process.env.BAHULAM_HOME;
    else process.env.BAHULAM_HOME = oldHome;
  }
});

test('replay detects a dropped event (mutated transcript) under strict; --no-strict recovers', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-replay-mut-'));
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  // 4 events, but K_transcript still declares 5 → inconsistent.
  fs.writeFileSync(transcriptPath, [USER, STARTED, I, K].map(e => JSON.stringify(e)).join('\n') + '\n');
  const io = { isTTY: false, out: { write() {} }, err: { write() {} } };
  assert.equal(await replayVerb([transcriptPath, '--json'], io), 1);              // strict fails
  assert.equal(await replayVerb([transcriptPath, '--json', '--no-strict'], io), 0); // --no-strict recovers
});

test('replay renderer flags select TUI and plain explicitly', async () => {
  assert.equal(parseReplayArgs(['run.jsonl', '--renderer', 'tui']).renderer, 'tui');
  assert.equal(parseReplayArgs(['run.jsonl', '--tui']).renderer, 'tui');
  assert.equal(parseReplayArgs(['run.jsonl', '--plain', '--tui']).plain, true);
  assert.throws(() => parseReplayArgs(['run.jsonl', '--renderer', 'unknown']), /renderer must be/);
  const transcriptPath = writeTranscript([USER, STARTED, F, I, K]);
  const out = [];
  const err = [];
  const io = { isTTY: false, out: { write: text => out.push(String(text)) }, err: { write: text => err.push(String(text)) } };
  assert.equal(await replayVerb([transcriptPath, '--tui', '--json'], io), 0);
  assert.equal(JSON.parse(out.at(-1)).renderer, 'plain');
  assert.ok(!err.join('').includes('\u001b'));
});

test('replay of a malformed transcript fails with the line number', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-replay-bad-'));
  const transcriptPath = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, `${JSON.stringify(I)}\ngarbage\n`);
  const io = { isTTY: false, out: { write() {} }, err: { write() {} } };
  await assert.rejects(() => replayVerb([transcriptPath], io), /line 2/);
});
