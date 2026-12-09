import crypto from 'node:crypto';

export const LOOP_STAGES = Object.freeze([
  'S1_preflight',
  'S2_boot',
  'S3_task_in',
  'S4_sandbox_attach',
  'S5_execute',
  'S6_classify',
  'S7_install_retry',
  'S8_oom_recovery',
  'S9_finalize',
]);

export const TERMINAL_REASONS = Object.freeze([
  'success',
  'fail_fast_oom',
  'capped_retries',
  'timeout_cli',
  'owner_abort',
  'infra_error',
]);

export const RECORD_KINDS = Object.freeze([
  'A_init',
  'orchestrator',
  'repository',
  'C_agent_card',
  'D_a2a_message',
  'E_sandbox',
  'F_result',
  'G_dep_recovery',
  'H_oom',
  'I_run',
  'J_contract',
  'K_transcript',
  'USER',
  'output_chunk',
]);

export const KIND_LESS_EVENTS = Object.freeze([
  'tool-call.started',
  'dep.install_output_chunk',
]);

export const LOOP_EMITTED_KINDS = Object.freeze([
  'USER',
  'tool-call.started',
  'output_chunk',
  'dep.install_output_chunk',
  'F_result',
  'G_dep_recovery',
  'H_oom',
  'I_run',
  'J_contract',
  'K_transcript',
]);

export const DEFAULTS = Object.freeze({
  maxAttempts: 3,
  bumpToMemoryMib: 1024,
  memoryDefaultMib: 512,
  cliDeadlineMs: 180000,
  orchestratorPort: 8777,
  opensandboxPort: 8090,
  workerPortBase: 20000,
  workerPortModulo: 20000,
  sandboxTtlSeconds: 600,
  abortHardExitWindowMs: 2000,
  storageMode: 'in_memory',
  commandTimeoutMs: 180000,
  chunkMaxBytes: 8192,
});

export const EXIT_CODES = Object.freeze({
  success: 0,
  fail_fast_oom: 1,
  capped_retries: 1,
  timeout_cli: 1,
  infra_error: 1,
  owner_abort: 130,
});

export function isoNow(date = new Date()) {
  return date.toISOString();
}

export function newRunId() {
  return crypto.randomUUID();
}

export function newCallId() {
  return crypto.randomUUID();
}

export function newMessageId() {
  return crypto.randomUUID();
}

export function exitCodeFor(terminalReason) {
  return EXIT_CODES[terminalReason] ?? 1;
}

export function assertTerminalReason(reason) {
  if (!TERMINAL_REASONS.includes(reason)) {
    throw new Error(`Unknown terminal_reason: ${String(reason)}`);
  }
  return reason;
}

export function attemptLabel(attempt, maxAttempts) {
  return `attempt ${attempt}/${maxAttempts}`;
}