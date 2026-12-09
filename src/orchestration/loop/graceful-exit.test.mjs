import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSigintController, installTerminalRestoreGuard } from './graceful-exit.mjs';

test('first Ctrl+C triggers graceful abort; second within 2s hard-exits (TUI-Q5=B)', () => {
  const calls = [];
  let now = 1000;
  const controller = createSigintController({
    now: () => now,
    windowMs: 2000,
    onGracefulAbort: () => calls.push('graceful'),
    onHardExit: () => calls.push('hard'),
  });
  assert.equal(controller.handleSigint(), 'graceful');
  assert.equal(controller.handleSigint(), 'hard');
  assert.deepEqual(calls, ['graceful', 'hard']);
});

test('a second press after the 2s window counts as a new first press', () => {
  const calls = [];
  let now = 1000;
  const controller = createSigintController({
    now: () => now,
    windowMs: 2000,
    onGracefulAbort: () => calls.push('graceful'),
    onHardExit: () => calls.push('hard'),
  });
  controller.handleSigint();
  controller.reset();
  now = 5000;
  assert.equal(controller.handleSigint(), 'graceful');
  assert.deepEqual(calls, ['graceful', 'graceful']);
  assert.equal(controller.state().handled, false);
});

test('a press while the graceful abort is still running yields aborting', () => {
  const calls = [];
  let now = 1000;
  const controller = createSigintController({
    now: () => now,
    windowMs: 2000,
    onGracefulAbort: () => calls.push('graceful'),
    onHardExit: () => calls.push('hard'),
  });
  controller.handleSigint();
  now = 5000;
  assert.equal(controller.handleSigint(), 'aborting');
  assert.deepEqual(calls, ['graceful']);
});

test('graceful handler failure resets the armed state instead of wedging', () => {
  const controller = createSigintController({
    windowMs: 2000,
    onGracefulAbort: () => { throw new Error('abort blew up'); },
    onHardExit: () => {},
  });
  assert.throws(() => controller.handleSigint(), /graceful abort handler failed/);
  assert.equal(controller.state().gracefulRunning, false);
});

test('terminal restore guard leaves the terminal cooked (never raw) — AC-18', () => {
  const stdin = {
    isRaw: true,
    setRawMode(mode) {
      stdin.isRaw = mode;
    },
  };
  const guard = installTerminalRestoreGuard({ stdin });
  assert.equal(guard.wasRawAtInstall, true);
  const result = guard.finish({ why: 'exit' });
  assert.equal(result.restored, true);
  assert.equal(stdin.isRaw, false);
  const again = guard.finish();
  assert.equal(again.restored, true);
});

test('guard is a no-op when the terminal was never raw', () => {
  const stdin = { isRaw: false, setRawMode() { throw new Error('never called'); } };
  const guard = installTerminalRestoreGuard({ stdin });
  assert.equal(guard.wasRawAtInstall, false);
  const result = guard.finish();
  assert.equal(result.restored, true);
});