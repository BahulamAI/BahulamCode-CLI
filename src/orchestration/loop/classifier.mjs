export const FAILURE_KINDS = Object.freeze({
  DEPENDENCY: 'dependency',
  OOM: 'oom',
  FAILURE: 'failure',
  UNKNOWN: 'unknown',
});

export const OOM_EXIT_CODE = 137;

const OOM_PATTERNS = [
  /\bkilled\b/i,
  /out of (virtual )?memory/i,
  /cannot allocate memory/i,
  /memoryerror/i,
  /memory limit exceeded/i,
  /std::bad_alloc/i,
];

const DEPENDENCY_PATTERNS = [
  /modulenotfounderror/i,
  /no module named/i,
  /importerror/i,
  /cannot find module/i,
  /cannot find package/i,
  /module build failed/i,
  /npm err/i,
  /pip install/i,
  /error: could not find a version/i,
  /no matching distribution/i,
  /command not found/i,
  /not found in \$\{?path\}?/i,
];

export function classifyFailure({ exit_code, stderr_tail_16k = '', stdout_tail_16k = '' }) {
  const stderr = String(stderr_tail_16k || '');
  const stdout = String(stdout_tail_16k || '');
  const combined = `${stderr}\n${stdout}`;
  const signals = [];

  const oomHard = exit_code === OOM_EXIT_CODE;
  if (oomHard) signals.push('exit_code=137');

  const oomText = OOM_PATTERNS.some(pattern => pattern.test(combined));
  if (oomText && !oomHard) signals.push('oom_text');

  const dependencyDetected = DEPENDENCY_PATTERNS.some(pattern => pattern.test(combined));
  if (dependencyDetected) signals.push('dependency_text');

  let kind;
  if (oomHard) {
    kind = FAILURE_KINDS.OOM;
  } else if (dependencyDetected) {
    kind = FAILURE_KINDS.DEPENDENCY;
  } else if (oomText) {
    kind = FAILURE_KINDS.OOM;
  } else if (exit_code !== null && exit_code !== undefined && exit_code !== 0) {
    kind = FAILURE_KINDS.FAILURE;
  } else {
    kind = FAILURE_KINDS.UNKNOWN;
  }

  return {
    kind,
    oomDetected: kind === FAILURE_KINDS.OOM,
    dependencyDetected: kind === FAILURE_KINDS.DEPENDENCY,
    signals,
    route: routeFor(kind),
  };
}

export function routeFor(kind) {
  if (kind === FAILURE_KINDS.DEPENDENCY) return 'install-retry';
  if (kind === FAILURE_KINDS.OOM) return 'oom-recovery';
  return 'generic-failure';
}

export function isOomFailure(result) {
  return result.oomDetected === true;
}

export function isDependencyFailure(result) {
  return result.dependencyDetected === true;
}