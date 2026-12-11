import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRunArgs, taskFromStdinSync, wantsInteractiveTui, RUN_HELP_TEXT } from './run-verb.mjs';
import { parseReplayArgs, REPLAY_HELP_TEXT } from './replay.mjs';

test('positional task becomes the arg-source task (GAP-14 source=arg)', () => {
  const opts = parseRunArgs(['deploy the demo', '--project', '/tmp/proj']);
  assert.equal(opts.task, 'deploy the demo');
  assert.equal(opts.source, 'arg');
  assert.equal(opts.project, '/tmp/proj');
});

test('--task flag and default bounds', () => {
  const opts = parseRunArgs(['--task', 'pip install numpy && train', '--max-attempts', '5', '--bump-mb', '1024']);
  assert.equal(opts.task, 'pip install numpy && train');
  assert.equal(opts.source, 'arg');
  assert.equal(opts.maxAttempts, 5);
  assert.equal(opts.bumpToMemoryMib, 1024);
});

test('unknown flags are rejected', () => {
  assert.throws(() => parseRunArgs(['--nope', 'x']), /Unknown bahulam run flag/);
});

test('TTY stdin never blocks on the fallback reader', () => {
  assert.equal(taskFromStdinSync({ isTTY: true }), null);
});

test('help and json/plain toggles parse', () => {
  const opts = parseRunArgs(['--json', '--emit-contract-stdout', 'task text']);
  assert.equal(opts.json, true);
  assert.equal(opts.emitContractStdout, true);
  assert.equal(opts.task, 'task text');
  assert.ok(RUN_HELP_TEXT.includes('S1-S9'));
});

test('Ink attaches only to an interactive color TTY', () => {
  const io = { isTTY: true, out: { isTTY: true } };
  const opts = { plain: false, json: false, emitContractStdout: false };
  const prior = { TERM: process.env.TERM, NO_COLOR: process.env.NO_COLOR };
  try {
    process.env.TERM = 'xterm-256color';
    delete process.env.NO_COLOR;
    assert.equal(wantsInteractiveTui(opts, io), true);
    assert.equal(wantsInteractiveTui({ ...opts, plain: true }, io), false);
    assert.equal(wantsInteractiveTui({ ...opts, emitContractStdout: true }, io), false);
    assert.equal(wantsInteractiveTui(opts, { isTTY: false, out: { isTTY: false } }), false);
    process.env.NO_COLOR = '1';
    assert.equal(wantsInteractiveTui(opts, io), false);
    delete process.env.NO_COLOR;
    process.env.TERM = 'dumb';
    assert.equal(wantsInteractiveTui(opts, io), false);
  } finally {
    for (const key of ['TERM', 'NO_COLOR']) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
});

test('replay args parse transcript path and flags', () => {
  const opts = parseReplayArgs(['/tmp/runs/r1/transcript.jsonl', '--plain', '--verbose']);
  assert.equal(opts.transcriptPath, '/tmp/runs/r1/transcript.jsonl');
  assert.equal(opts.plain, true);
  assert.equal(opts.verbose, true);
  assert.equal(opts.strict, true);
  assert.ok(REPLAY_HELP_TEXT.length > 0);
});
