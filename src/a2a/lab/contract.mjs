/**
 * Managed durable-consumer contract — the Node mirror of the frozen lab DTOs.
 *
 * Source of truth: `bahulam-control/lab/protocol.py` (Lead-owned, frozen).  Node
 * must not invent a field name, a subject token or a durable consumer name, so
 * every constant below is a literal copy and `V/terminal/b4.py` compares this
 * module's values against `protocol.py` at assertion time.
 *
 * This file is pure data + pure validation: no I/O, no broker, no timers.  That
 * is what lets the Local/HTTP paths import it without loading `nats` (B4).
 *
 * Wave 1 findings answered here:
 *   * F-3 — there was no fenced-result contract at all.  `FencedResult` and its
 *     wire request are defined once, here, and the consumer refuses to ack a
 *     result the server has not durably confirmed.
 *   * F-4 — a claim was a check-then-act HTTP call validated client-side.  A
 *     claim now has to yield a *scoped receipt* carrying `fence` plus
 *     `process_instance_id`; an unfenced receipt is a typed refusal, so an
 *     unauthorized executor can never reach the fixture.
 *   * F-6 — redelivery/reattach: the durable consumer name is frozen so a
 *     reattach binds the same server-side consumer instead of creating one.
 */

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Frozen subject map and consumer identity (mirrors protocol.py verbatim)
// ---------------------------------------------------------------------------

/** @type {string} */
export const SUBJECT_DISPATCH = 'wb.{tenant_key}.{workbench_key}.dispatch.v1';
/** @type {string} */
export const SUBJECT_RESULT = 'wb.{tenant_key}.{workbench_key}.result.v1';
/** @type {string} */
export const SUBJECT_EVENT = 'wb.{tenant_key}.{workbench_key}.event.v1';

/** @type {string} */
export const STREAM_WORKBENCH = 'WORKBENCH';
/** @type {string} */
export const STREAM_QUARANTINE = 'WORKBENCH_QUARANTINE';
/** @type {string} */
export const CONSUMER_DISPATCH = 'workbench-dispatch-pull';

/** Subject token rule, identical to `protocol._SUBJECT_TOKEN_RE`. */
export const SUBJECT_TOKEN_RE = /^[A-Za-z0-9_-]+$/;

/** Sha256 hex digest rule, identical to `protocol._is_hex_digest`. */
export const HEX_DIGEST_RE = /^[0-9a-f]{64}$/;

/** Concrete dispatch subject, anchored; groups are (tenant_key, workbench_key). */
export const DISPATCH_SUBJECT_RE = /^wb\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.dispatch\.v1$/;
export const RESULT_SUBJECT_RE = /^wb\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.result\.v1$/;

/** Wire paths.  The result route is the capability S1 must provide. */
export const CLAIM_PATH = (dispatchRef) =>
  `/v1/agent-runtime/dispatches/${encodeURIComponent(String(dispatchRef))}/claim`;
export const RESULT_PATH = '/v1/agent-runtime/results';

/** Stable reason/cause strings shared with the Python lab contract. */
export const CONSUMER_FAILURE_REASON = 'LAB_CONSUMER_INCOMPLETE';
export const CONSUMER_EXIT_CONFIG = 12;

/**
 * Typed contract violation.  A `code` is mandatory so callers (and the Python
 * suite) can assert a *named* cause instead of matching free text.
 */
export class ContractError extends Error {
  /**
   * @param {string} code stable machine-readable cause
   * @param {string} message human detail (never contains a credential)
   * @param {{permanent?: boolean}} [options]
   */
  constructor(code, message, { permanent = false } = {}) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
    this.permanent = permanent;
  }
}

function fail(code, message, options) {
  throw new ContractError(code, message, options);
}

function requireToken(value, label) {
  if (typeof value !== 'string' || !SUBJECT_TOKEN_RE.test(value)) {
    fail('invalid_subject_token', `invalid ${label} for subject: ${JSON.stringify(value)}`);
  }
  return value;
}

function requireNonEmpty(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail('invalid_identity', `${label} must be a non-empty string`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Subject builders (mirror protocol.subject_dispatch/subject_result)
// ---------------------------------------------------------------------------

export function subjectDispatch(tenantKey, workbenchKey) {
  return `wb.${requireToken(tenantKey, 'tenant_key')}.${requireToken(workbenchKey, 'workbench_key')}.dispatch.v1`;
}

export function subjectResult(tenantKey, workbenchKey) {
  return `wb.${requireToken(tenantKey, 'tenant_key')}.${requireToken(workbenchKey, 'workbench_key')}.result.v1`;
}

export function subjectEvent(tenantKey, workbenchKey) {
  return `wb.${requireToken(tenantKey, 'tenant_key')}.${requireToken(workbenchKey, 'workbench_key')}.event.v1`;
}

function parseSubject(subject, pattern, label) {
  if (typeof subject !== 'string') fail('invalid_subject', `${label} subject must be a string`);
  if (subject.includes('*') || subject.includes('>')) {
    fail('wildcard_subject', `${label} requires a concrete subject, got ${JSON.stringify(subject)}`);
  }
  const match = pattern.exec(subject);
  if (!match) fail('invalid_subject', `${label} subject does not match the frozen template: ${subject}`);
  return { tenantKey: match[1], workbenchKey: match[2] };
}

// ---------------------------------------------------------------------------
// Identity DTOs (mirror protocol.DispatchIdentity / ExecutorBinding)
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} DispatchIdentity
 * @property {string} tenant_id
 * @property {string} run_id
 * @property {string} task_id
 * @property {string} attempt_id
 * @property {string} dispatch_id
 */

/** Build a frozen DispatchIdentity; `message_id` is always `dispatch_id`. */
export function dispatchIdentity(input) {
  const identity = {
    tenant_id: requireNonEmpty(input?.tenant_id, 'tenant_id'),
    run_id: requireNonEmpty(input?.run_id, 'run_id'),
    task_id: requireNonEmpty(input?.task_id, 'task_id'),
    attempt_id: requireNonEmpty(input?.attempt_id, 'attempt_id'),
    dispatch_id: requireNonEmpty(input?.dispatch_id, 'dispatch_id'),
  };
  Object.defineProperty(identity, 'message_id', {
    value: identity.dispatch_id,
    enumerable: true,
    writable: false,
  });
  return Object.freeze(identity);
}

/**
 * @typedef {Object} ExecutorBinding
 * @property {string} tenant_id
 * @property {string} dispatch_id
 * @property {string} attempt_id
 * @property {number} fence
 * @property {string} process_instance_id
 */

/**
 * Build an ExecutorBinding.  `fence` must be an integer >= 1: a zero, missing or
 * string fence is a refusal, never a default (Wave 1 finding F-4).
 */
export function executorBinding(input) {
  if (!Number.isInteger(input?.fence) || input.fence < 1) {
    fail('claim_unfenced', 'ExecutorBinding.fence must be an integer >= 1', { permanent: true });
  }
  requireNonEmpty(input?.process_instance_id, 'process_instance_id');
  return Object.freeze({
    tenant_id: requireNonEmpty(input?.tenant_id, 'tenant_id'),
    dispatch_id: requireNonEmpty(input?.dispatch_id, 'dispatch_id'),
    attempt_id: requireNonEmpty(input?.attempt_id, 'attempt_id'),
    fence: input.fence,
    process_instance_id: input.process_instance_id,
  });
}

/** True when `a` strictly supersedes `b` for the same lease (mirror of .supersedes). */
export function bindingSupersedes(a, b) {
  if (!a || !b) return false;
  if (a.dispatch_id !== b.dispatch_id || a.attempt_id !== b.attempt_id) return false;
  return a.fence > b.fence;
}

// ---------------------------------------------------------------------------
// Scoped receipt — the answer to the non-atomic claim (F-4)
// ---------------------------------------------------------------------------

/**
 * Validate the Control Plane's claim response into a scoped receipt.
 *
 * The server currently returns `{authorized, agent_id, process_instance_id,
 * run_id, task_id, attempt_id}` and no fence (S1 owns adding it).  A receipt
 * without a fence is rejected here, which is exactly why the consumer executes
 * zero tasks against today's server instead of executing unfenced.
 *
 * @param {Record<string, unknown>} response
 * @param {{tenant_id: string, dispatch_id: string, attempt_id: string}} expected
 */
export function scopedReceipt(response, expected) {
  if (response?.authorized !== true) {
    fail('claim_denied', 'Control Plane did not authorize this execution attempt', { permanent: true });
  }
  if (expected && response?.process_instance_id !== expected.process_instance_id) {
    fail('claim_process_mismatch', 'Control Plane authorized a different process instance', { permanent: true });
  }
  if (response?.fence === undefined || response?.fence === null) {
    fail('claim_unfenced', 'claim receipt carries no fence; refusing to execute', { permanent: true });
  }
  const binding = executorBinding({
    tenant_id: expected?.tenant_id,
    dispatch_id: expected?.dispatch_id,
    attempt_id: response?.attempt_id ?? expected?.attempt_id,
    fence: response?.fence,
    process_instance_id: response?.process_instance_id,
  });
  if (binding.attempt_id !== expected?.attempt_id || binding.dispatch_id !== expected?.dispatch_id) {
    fail('claim_identity_mismatch', 'claim receipt describes a different dispatch', { permanent: true });
  }
  return Object.freeze({ binding, authorized: true });
}

// ---------------------------------------------------------------------------
// Fenced result (F-3)
// ---------------------------------------------------------------------------

/**
 * Build a FencedResult and enforce every frozen cross-field invariant.  The
 * same binding the executor was granted is the one it must present, so a replay
 * cannot insert a second row.
 *
 * @param {{
 *   identity: DispatchIdentity,
 *   binding: ExecutorBinding,
 *   terminal?: boolean,
 *   payloadDigest: string,
 *   artifactRef?: string|null,
 * }} input
 */
export function fencedResult(input) {
  const identity = input?.identity;
  const binding = input?.binding;
  if (!identity || typeof identity !== 'object') fail('invalid_identity', 'FencedResult.identity is required');
  if (!binding || typeof binding !== 'object') fail('claim_unfenced', 'FencedResult.binding is required', { permanent: true });

  if (identity.dispatch_id !== binding.dispatch_id) {
    fail('result_identity_mismatch', 'FencedResult identity/binding dispatch mismatch', { permanent: true });
  }
  if (identity.attempt_id !== binding.attempt_id) {
    fail('result_identity_mismatch', 'FencedResult identity/binding attempt mismatch', { permanent: true });
  }
  if (identity.tenant_id !== binding.tenant_id) {
    fail('result_identity_mismatch', 'FencedResult identity/binding tenant mismatch', { permanent: true });
  }
  if (!Number.isInteger(binding.fence) || binding.fence < 1) {
    fail('claim_unfenced', 'FencedResult binding fence must be >= 1', { permanent: true });
  }
  if (typeof input.payloadDigest !== 'string' || !HEX_DIGEST_RE.test(input.payloadDigest)) {
    fail('invalid_payload_digest', 'FencedResult.payload_digest must be sha256 hex');
  }
  const artifactRef = input.artifactRef ?? null;
  if (artifactRef !== null && (typeof artifactRef !== 'string' || artifactRef.length === 0)) {
    fail('invalid_artifact_ref', 'FencedResult.artifact_ref must be a non-empty string or null');
  }
  return Object.freeze({
    identity,
    binding,
    terminal: input.terminal !== false,
    payload_digest: input.payloadDigest,
    artifact_ref: artifactRef,
  });
}

/**
 * The exact request body this client sends for a fenced result.
 *
 * S1's server route must accept this shape:
 *
 *   POST /v1/agent-runtime/results
 *   {
 *     message_id, tenant_id, run_id, task_id, attempt_id, dispatch_id,
 *     process_instance_id, fence, terminal, payload_digest, artifact_ref
 *   }
 *
 * `message_id` is repeated so the server can dedupe a replay on the same
 * identity as the broker message (`message_id === dispatch_id`).
 */
export function fencedResultRequest(result) {
  if (!result || typeof result !== 'object') fail('invalid_result', 'fenced result is required');
  const { identity, binding } = result;
  const body = {
    message_id: identity.dispatch_id,
    tenant_id: identity.tenant_id,
    run_id: identity.run_id,
    task_id: identity.task_id,
    attempt_id: identity.attempt_id,
    dispatch_id: identity.dispatch_id,
    process_instance_id: binding.process_instance_id,
    fence: binding.fence,
    terminal: result.terminal === true,
    payload_digest: result.payload_digest,
    artifact_ref: result.artifact_ref ?? null,
  };
  if (body.message_id !== body.dispatch_id) fail('result_identity_mismatch', 'message_id must equal dispatch_id');
  return body;
}

/**
 * Validate the Control Plane's result receipt.  Only `recorded === true` with a
 * matching fence counts as *durable confirmation* — the one thing that may
 * unlock an ack.
 *
 * @param {Record<string, unknown>} response
 * @param {{dispatch_id: string, fence: number}} expected
 */
export function resultConfirmation(response, expected) {
  if (response && response.capability_absent === true) {
    fail('result_contract_absent', 'Control Plane has no fenced-result route (S1 capability missing)', {
      permanent: true,
    });
  }
  if (response?.recorded !== true) {
    fail('result_not_durable', 'Control Plane did not durably record the fenced result');
  }
  if (response?.fence !== expected?.fence) {
    fail('result_fence_mismatch', 'Control Plane recorded a different fence', { permanent: true });
  }
  if (response?.dispatch_id !== undefined && response.dispatch_id !== expected?.dispatch_id) {
    fail('result_identity_mismatch', 'Control Plane recorded a different dispatch', { permanent: true });
  }
  return Object.freeze({
    durable: true,
    dispatch_id: expected.dispatch_id,
    fence: expected.fence,
    result_id: typeof response.result_id === 'string' ? response.result_id : null,
    duplicate: response.duplicate === true,
  });
}

// ---------------------------------------------------------------------------
// Dispatch message parsing
// ---------------------------------------------------------------------------

/**
 * Parse one pulled JetStream message into a dispatch.
 *
 * The SUBJECT is authoritative for the tenant/workbench scope (a body field
 * cannot widen the subscription), and the broker message id must equal the
 * dispatch id so a redelivery keeps one identity.
 *
 * @param {{subject: string, data: Uint8Array|string, messageId?: string}} message
 */
export function parseDispatchMessage(message) {
  const { tenantKey, workbenchKey } = parseSubject(message?.subject, DISPATCH_SUBJECT_RE, 'dispatch');
  let raw;
  try {
    const text =
      typeof message.data === 'string' ? message.data : new TextDecoder('utf-8').decode(message.data ?? new Uint8Array());
    raw = JSON.parse(text);
  } catch (error) {
    fail('malformed_dispatch', `dispatch body is not JSON: ${error.message}`, { permanent: true });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('malformed_dispatch', 'dispatch body must be a JSON object', { permanent: true });
  }
  if (raw.event_class !== undefined && raw.event_class !== 'dispatch') {
    fail('unknown_event_class', `unknown event_class: ${String(raw.event_class)}`, { permanent: true });
  }
  const identity = dispatchIdentity({
    tenant_id: raw.tenant_id,
    run_id: raw.run_id,
    task_id: raw.task_id,
    attempt_id: raw.attempt_id,
    dispatch_id: raw.dispatch_id,
  });
  const messageId = message.messageId ?? raw.message_id ?? identity.dispatch_id;
  if (messageId !== identity.dispatch_id) {
    fail('message_identity_mismatch', 'message_id must equal dispatch_id (stable identity)', { permanent: true });
  }
  const instruction = typeof raw.instruction === 'string' ? raw.instruction : '';
  return Object.freeze({
    identity,
    instruction,
    tenantKey,
    workbenchKey,
    subject: message.subject,
    message_id: identity.dispatch_id,
  });
}

// ---------------------------------------------------------------------------
// Digest helpers
// ---------------------------------------------------------------------------

/** Deterministic JSON with sorted object keys, so a digest is reproducible. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/** sha256 hex over a string, Uint8Array or plain object (canonicalised). */
export function sha256Hex(value) {
  const bytes =
    typeof value === 'string'
      ? Buffer.from(value, 'utf8')
      : value instanceof Uint8Array
        ? value
        : Buffer.from(canonicalJson(value), 'utf8');
  return createHash('sha256').update(bytes).digest('hex');
}

// ---------------------------------------------------------------------------
// Consumer configuration
// ---------------------------------------------------------------------------

/**
 * Pull-consumer binding config.  The durable name is frozen; `filter_subject`
 * is the concrete dispatch subject for exactly one tenant+workbench.
 */
export function durableConsumerConfig({ subject, ackWaitMs = 30_000, maxDeliver = 5 }) {
  const concrete = parseSubject(subject, DISPATCH_SUBJECT_RE, 'dispatch');
  return Object.freeze({
    durable_name: CONSUMER_DISPATCH,
    name: CONSUMER_DISPATCH,
    deliver_policy: 'all',
    ack_policy: 'explicit',
    ack_wait: ackWaitMs * 1_000_000, // nanoseconds, as JetStream expects
    max_deliver: maxDeliver,
    filter_subject: subjectDispatch(concrete.tenantKey, concrete.workbenchKey),
  });
}
