import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TranscriptWriter, readTranscriptLines } from './index.mjs';

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `axb-contract-${label}-`));
}

const TS = '2026-12-09T10:00:00.000Z';

test('appends one JSONL line per record with per-line flush and exact byte accounting', () => {
  const dir = tmpDir('t1');
  const p = path.join(dir, 'runs', 'r1', 'transcript.jsonl');
  const w = new TranscriptWriter(p);
  const rec = { ts: TS, kind: 'USER', text: 'hello' };
  const size1 = w.write(rec);
  assert.equal(fs.existsSync(p), true);
  const onDisk1 = fs.readFileSync(p, 'utf8');
  assert.ok(onDisk1.endsWith('\n'));
  assert.equal(onDisk1.trim(), JSON.stringify(rec));
  const w2 = new TranscriptWriter(p);
  const second = { ts: TS, kind: 'USER', text: 'again' };
  w2.write(second);
  assert.equal(w2.eventCount, 1);
  const expected2 = Buffer.byteLength(onDisk1, 'utf8') + Buffer.byteLength(JSON.stringify(second) + '\n', 'utf8');
  assert.equal(w2.sizeBytes, expected2);
  w.finalize();
  w2.finalize();
  assert.equal(w.eventCount, 1);
  assert.equal(w.sizeBytes, size1);
  const lines = readTranscriptLines(p);
  assert.equal(lines.length, 2);
});

test('size_bytes equals exact on-disk size after finalize (per-line flush, no partial line)', () => {
  const dir = tmpDir('t2');
  const p = path.join(dir, 'runs', 'r1', 'transcript.jsonl');
  const w = new TranscriptWriter(p);
  for (let i = 0; i < 25; i += 1) {
    w.write({ ts: TS, kind: 'USER', text: `line-${i}` });
  }
  w.finalize();
  const statSize = fs.statSync(p).size;
  assert.equal(w.sizeBytes, statSize);
  assert.equal(w.eventCount, 25);
  assert.equal(readTranscriptLines(p).length, 25);
});

test('two concurrent writers never interleave lines (O_APPEND single write per line)', () => {
  const dir = tmpDir('t3');
  const p = path.join(dir, 'runs', 'r1', 'transcript.jsonl');
  const a = new TranscriptWriter(p);
  const b = new TranscriptWriter(p);
  for (let i = 0; i < 500; i += 1) {
    if (i % 2 === 0) a.write({ ts: TS, kind: 'USER', text: `a-${i}` });
    else b.write({ ts: TS, kind: 'USER', text: `b-${i}` });
  }
  a.finalize();
  b.finalize();
  const raw = fs.readFileSync(p, 'utf8').trimEnd().split('\n');
  assert.equal(raw.length, 500);
  for (const chunk of raw) {
    const parsed = JSON.parse(chunk);
    assert.ok(parsed.ts === TS && parsed.kind === 'USER');
  }
});

test('finalize() then toKRecordFields() yields the K record fields', () => {
  const dir = tmpDir('t4');
  const p = path.join(dir, 'runs', 'r1', 'transcript.jsonl');
  const w = new TranscriptWriter(p);
  w.write({ ts: TS, kind: 'USER', text: 'x' });
  w.finalize();
  const k = w.toKRecordFields(TS);
  assert.equal(k.kind, 'K_transcript');
  assert.equal(k.format, 'jsonl');
  assert.equal(k.event_count, 1);
  assert.equal(k.size_bytes, fs.statSync(p).size);
  assert.equal(k.transcript_path, p);
});

test('write after finalize throws (explicit, never silently dropped)', () => {
  const dir = tmpDir('t5');
  const p = path.join(dir, 'r1', 'transcript.jsonl');
  const w = new TranscriptWriter(p);
  w.finalize();
  assert.throws(() => w.write({ ts: TS, kind: 'USER', text: 'late' }), /closed/);
});