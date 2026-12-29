/**
 * JetStream transport — LAZY-LOADED (AC-19).
 *
 * The `nats` module is imported *inside* the function that needs it, never at module
 * top level and never from a path reachable by `--local`. That is what lets Local mode
 * complete when Temporal AND NATS are absent and the module is genuinely unresolvable.
 *
 * Gate 3 contract:
 *   - the ledger stays the correctness boundary; broker dedupe is an optimisation;
 *   - `message_id` MUST equal the opaque `dispatch_id` (same identity as HTTP, AC-07);
 *   - a message is ACKed only AFTER a durable local accept (claim-before-ACK);
 *   - exhausted / malformed / unauthorized messages go to a bounded quarantine with an
 *     audit record — never a silent drop.
 */

/** Bounded quarantine ceiling. "Bounded" needs a number. */
export const QUARANTINE_CEILING = 1000;

/** Delivery dispositions shared with the HTTP transport (AC-07). */
export const DISPOSITION = Object.freeze({
  DELIVERED: 'delivered',
  AMBIGUOUS: 'ambiguous',
  RETRYABLE_FAILURE: 'retryable_failure',
  PERMANENT_FAILURE: 'permanent_failure',
});

/**
 * Fail-closed decoder for `event_class` (owner Decision 2).
 * Unknown values are rejected; they are never defaulted or passed through.
 */
export const KNOWN_EVENT_CLASSES = Object.freeze(['dispatch', 'result']);

export function rejectUnknownEventClass(value) {
  if (typeof value !== 'string' || !KNOWN_EVENT_CLASSES.includes(value)) {
    const error = new Error(`unknown event_class: ${String(value)}`);
    error.code = 'unknown_event_class';
    throw error;
  }
  return value;
}

/**
 * Load the NATS client lazily.
 * Throws a typed error when the module is unavailable — callers must treat that as a
 * transport-unavailable condition, never as permission to fall back to direct execution.
 */
function isModuleMissing(error) {
  return (
    error &&
    (error.code === 'ERR_MODULE_NOT_FOUND' ||
      error.code === 'MODULE_NOT_FOUND' ||
      /Cannot find (module|package)/i.test(error.message ?? ''))
  );
}

export async function loadNats() {
  try {
    return await import('nats');
  } catch (error) {
    if (isModuleMissing(error)) {
      const typed = new Error('nats client module is not installed');
      typed.code = 'nats_unavailable';
      typed.cause = error;
      throw typed;
    }
    throw error;
  }
}

/**
 * Redelivery policy mirroring the server-side consumer settings (A15).
 * ackWait 30s, maxDeliver 5, bounded backoff capped at 120s.
 */
export const DELIVERY_POLICY = Object.freeze({
  ackWaitMs: 30_000,
  maxDeliver: 5,
  backoffMs: Object.freeze([30_000, 60_000, 90_000, 120_000]),
});

/**
 * Decide the next action for a message given its delivery count.
 * Pure and side-effect free so it can be unit-tested without a broker.
 */
export function classifyDelivery(deliveryCount, { error = null, authorized = true } = {}) {
  if (!authorized) {
    return { action: 'quarantine', reason: 'unauthorized' };
  }
  if (error && error.permanent) {
    return { action: 'quarantine', reason: error.reason ?? 'permanent_failure' };
  }
  if (deliveryCount >= DELIVERY_POLICY.maxDeliver) {
    return { action: 'quarantine', reason: 'max_deliver_exhausted' };
  }
  return { action: 'redeliver', delayMs: DELIVERY_POLICY.backoffMs[
    Math.min(deliveryCount - 1, DELIVERY_POLICY.backoffMs.length - 1)
  ] };
}

/**
 * Enforce the quarantine ceiling. Returns false when the ceiling is reached, so the
 * caller emits a typed audit event instead of dropping the message silently.
 */
export function quarantineHasCapacity(currentCount) {
  return currentCount < QUARANTINE_CEILING;
}
