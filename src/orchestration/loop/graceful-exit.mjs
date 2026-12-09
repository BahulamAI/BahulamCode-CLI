import { DEFAULTS } from './lifecycle.mjs';

export function createSigintController({
  onGracefulAbort,
  onHardExit,
  windowMs = DEFAULTS.abortHardExitWindowMs,
  now = () => Date.now(),
} = {}) {
  let firstPressAt = null;
  let gracefulRunning = false;
  let handled = false;

  function handleSigint() {
    const current = now();
    if (firstPressAt !== null && current - firstPressAt <= windowMs) {
      handled = true;
      if (onHardExit) {
        try { onHardExit(); } catch { return 'hard'; }
      }
      return 'hard';
    }
    if (gracefulRunning) return 'aborting';
    firstPressAt = current;
    gracefulRunning = true;
    try { onGracefulAbort(); } catch { gracefulRunning = false; throw new Error('graceful abort handler failed'); }
    return 'graceful';
  }

  function reset() {
    firstPressAt = null;
    gracefulRunning = false;
  }

  function state() {
    return { firstPressAt, gracefulRunning, handled, windowMs };
  }

  return { handleSigint, reset, state };
}

export function installTerminalRestoreGuard({ stdin = process.stdin, logger = null } = {}) {
  const wasRaw = Boolean(stdin && typeof stdin.isRaw === 'boolean' && stdin.isRaw);

  function ensureRestored() {
    if (stdin && typeof stdin.setRawMode === 'function' && stdin.isRaw) {
      try {
        stdin.setRawMode(false);
        return { restored: true, wasRaw: true };
      } catch (error) {
        return { restored: false, wasRaw: true, error: error.message };
      }
    }
    return { restored: true, wasRaw: Boolean(wasRaw) };
  }

  function finish({ why = 'exit' } = {}) {
    const result = ensureRestored();
    if (!result.restored && logger?.warn) logger.warn(`terminal restore failed (${why}): ${result.error}`);
    return result;
  }

  return { ensureRestored, finish, wasRawAtInstall: wasRaw };
}

export function wireProcessSignals({ controller, stdin = process.stdin } = {}) {
  const guard = installTerminalRestoreGuard({ stdin });
  const handler = () => controller.handleSigint();
  const cleanup = () => {
    process.removeListener('SIGINT', handler);
    guard.finish({ why: 'signals-unwired' });
  };
  process.on('SIGINT', handler);
  return { cleanup, guard };
}