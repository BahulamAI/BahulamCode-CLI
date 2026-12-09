export const F_STATUS_VALUES = Object.freeze(['pass', 'fail', 'not-run', 'unsupported']);
export const F_STATUS_PASS = 'pass';
export const F_STATUS_FAIL = 'fail';
export const F_STATUS_NOT_RUN = 'not-run';
export const F_STATUS_UNSUPPORTED = 'unsupported';

const WRAPPER_STATUSES = Object.freeze(['passed', 'failed', 'error']);
const TAIL_BYTES = 16 * 1024;

export const WRAPPER_TO_F_STATUS = Object.freeze({
  passed: F_STATUS_PASS,
  failed: F_STATUS_FAIL,
  error: F_STATUS_FAIL,
});

export function mapWrapperStatus(wrapperStatus) {
  if (!WRAPPER_STATUSES.includes(wrapperStatus)) {
    throw new Error(`Unknown wrapper status: ${String(wrapperStatus)}`);
  }
  return WRAPPER_TO_F_STATUS[wrapperStatus];
}

export function isWrapperResponse(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.sandbox_id !== 'string' || value.sandbox_id.length === 0) return false;
  if (!Number.isInteger(value.exit_code)) return false;
  if (!WRAPPER_STATUSES.includes(value.status)) return false;
  if (typeof value.stdout !== 'string' || typeof value.stderr !== 'string') return false;
  if (!Number.isInteger(value.duration_ms) || value.duration_ms < 0) return false;
  return true;
}

export function assertFStatus(value) {
  if (!F_STATUS_VALUES.includes(value)) {
    throw new Error(`Invalid F.status: ${String(value)}`);
  }
  return value;
}

export function tailIsTruncated(tail) {
  const length = Buffer.byteLength(tail || '', 'utf8');
  return length >= TAIL_BYTES;
}

export function truncateTo16k(text) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= TAIL_BYTES) return { tail: buffer.toString('utf8'), truncated: false };
  return { tail: buffer.subarray(buffer.length - TAIL_BYTES).toString('utf8'), truncated: true };
}

export function buildExecEvidence({
  wrapperResponse,
  command,
  agentSlug = null,
  attempt = 1,
  bumpToMemoryMib = null,
  infraOverride = null,
}) {
  if (!isWrapperResponse(wrapperResponse)) {
    throw new Error('wrapper-exec-response/v1 evidence requires a valid wrapper-response/v1 payload.');
  }
  const infraError = infraOverride === true || wrapperResponse.status === 'error';
  const stdout = truncateTo16k(wrapperResponse.stdout);
  const stderr = truncateTo16k(wrapperResponse.stderr);
  const evidence = {
    sandbox_id: wrapperResponse.sandbox_id,
    status: mapWrapperStatus(wrapperResponse.status),
    exit_code: wrapperResponse.exit_code,
    stdout_tail_16k: stdout.tail,
    stderr_tail_16k: stderr.tail,
    duration_ms: wrapperResponse.duration_ms,
    attempt,
    bump_to_memory_mib: bumpToMemoryMib,
  };
  return {
    evidence,
    infra_error: infraError,
    command,
    agent_slug: agentSlug || null,
    stdout_bytes: Buffer.byteLength(wrapperResponse.stdout || '', 'utf8'),
    stderr_bytes: Buffer.byteLength(wrapperResponse.stderr || '', 'utf8'),
    stdout_truncated: stdout.truncated,
    stderr_truncated: stderr.truncated,
  };
}

export function buildCliSidedEvidence({ status, attempt = 1, bumpToMemoryMib = null, reason = null }) {
  assertFStatus(status);
  if (status !== F_STATUS_NOT_RUN && status !== F_STATUS_UNSUPPORTED) {
    throw new Error('Cli-sided classification is only valid for not-run / unsupported.');
  }
  const evidence = {
    sandbox_id: null,
    status,
    exit_code: null,
    stdout_tail_16k: '',
    stderr_tail_16k: '',
    duration_ms: 0,
    attempt,
    bump_to_memory_mib: bumpToMemoryMib,
  };
  return { evidence, infra_error: false, reason };
}

export function buildErrorEvidence({ message, attempt = 1, bumpToMemoryMib = null }) {
  const evidence = {
    sandbox_id: null,
    status: F_STATUS_FAIL,
    exit_code: null,
    stdout_tail_16k: '',
    stderr_tail_16k: String(message ?? '').slice(0, 1024),
    duration_ms: 0,
    attempt,
    bump_to_memory_mib: bumpToMemoryMib,
  };
  return {
    evidence,
    infra_error: true,
    command: null,
    agent_slug: null,
    stdout_bytes: 0,
    stderr_bytes: Buffer.byteLength(evidence.stderr_tail_16k, 'utf8'),
    stdout_truncated: false,
    stderr_truncated: false,
  };
}