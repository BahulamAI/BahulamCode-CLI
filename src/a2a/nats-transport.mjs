import { measuring, observe } from './lab/telemetry.mjs';
/**
 * JetStream transport — real Managed primitives behind a LAZY boundary (AC-19).
 *
 * Wave 1 finding F-2: this module had a loader, a policy constant and a pure
 * classifier, and **no** connect, subscribe, pull, ack, claim, result or
 * quarantine path.  The primitives now live here:
 *
 *   * `createBrokerClient`   — broker connection lifecycle (delegates to lab/client)
 *   * `ensureDurableConsumer`— idempotent bind of the FROZEN durable name (F-6)
 *   * `createManagedNatsConsumer` — wires the pull loop to the real JetStream
 *     message dispositions (ack / nak / term / quarantine)
 *
 * The `nats` module is still reached only through `loadNats()` — a dynamic import
 * inside the function that needs it, never at module top level.  Importing this
 * module must not pull `nats` into the process, so `--local` and `--managed
 * --http` keep a broker-library import count of zero (F-7).
 *
 * Gate 3 contract preserved:
 *   - the ledger stays the correctness boundary; broker dedupe is an optimisation;
 *   - `message_id` MUST equal the opaque `dispatch_id` (same identity as HTTP, AC-07);
 *   - a message is settled only AFTER durable confirmation (the ordering itself is
 *     enforced in `lab/consumer.mjs`, not here);
 *   - exhausted / malformed / unauthorized messages go to a bounded quarantine with
 *     an audit record — never a silent drop.
 */

import {
  CONSUMER_DISPATCH,
  STREAM_WORKBENCH,
  durableConsumerConfig,
} from './lab/contract.mjs';
import {
  ManagedBrokerClient,
  NatsUnavailableError,
  loadNatsModule,
} from './lab/client.mjs';
import { createManagedConsumer } from './lab/consumer.mjs';
export { connectionOptions } from './lab/client.mjs';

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
export async function loadNats() {
  return loadNatsModule();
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

// ---------------------------------------------------------------------------
// Primitives (F-2): connect → bind → pull → settle
// ---------------------------------------------------------------------------

/**
 * Create the broker connection client.  Nothing connects until `connect()` is
 * awaited, and the `nats` module is not loaded until then either.
 *
 * @param {{settings: Record<string, unknown>, loader?: Function, connector?: Function}} config
 */
export function createBrokerClient(config) {
  return new ManagedBrokerClient(config ?? {});
}

/**
 * Bind (or reuse) the FROZEN durable consumer and return its pull consumer.
 *
 * Idempotency is the point: `jsm.consumers.info` is tried first, and the consumer
 * is only created when it genuinely does not exist.  A reattach therefore lands
 * on the SAME durable name, so a second process cannot create a parallel
 * delivery stream (F-6).  An existing consumer whose filter subject does not
 * match this session's tenant/workbench scope is a refusal, not a rebind.
 *
 * @param {{client: ManagedBrokerClient, tenantKey: string, workbenchKey: string}} config
 */
export async function ensureDurableConsumer({ client, tenantKey, workbenchKey }) {
  const config = durableConsumerConfig({
    subject: `wb.${tenantKey}.${workbenchKey}.dispatch.v1`,
    ackWaitMs: DELIVERY_POLICY.ackWaitMs,
    maxDeliver: DELIVERY_POLICY.maxDeliver,
  });
  const manager = await client.jetstreamManager();
  let info = null;
  let created = false;
  try {
    info = await manager.consumers.info(STREAM_WORKBENCH, CONSUMER_DISPATCH);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (info) {
    const existingConfig = info?.config ?? {};
    const existingFilter = existingConfig.filter_subject;
    const existingFilters = Array.isArray(existingConfig.filter_subjects)
      ? existingConfig.filter_subjects
      : null;
    const hasExactSingleFilter = existingFilter === config.filter_subject
      && (!existingFilters || (existingFilters.length === 1 && existingFilters[0] === config.filter_subject));
    const hasExactFilterList = !existingFilter
      && existingFilters !== null
      && existingFilters.length === 1
      && existingFilters[0] === config.filter_subject;
    if (!hasExactSingleFilter && !hasExactFilterList) {
      const bound = existingFilters
        ? JSON.stringify(existingFilters)
        : (existingFilter ?? '<none>');
      const error = new Error(
        `durable consumer ${CONSUMER_DISPATCH} is bound to ${bound}, not ${config.filter_subject}`,
      );
      error.code = 'consumer_scope_conflict';
      error.permanent = true;
      throw error;
    }
    if (existingConfig.ack_policy !== 'explicit') {
      const error = new Error(
        `durable consumer ${CONSUMER_DISPATCH} has ack_policy ${existingConfig.ack_policy ?? '<none>'}, expected 'explicit'`,
      );
      error.code = 'consumer_policy_conflict';
      error.permanent = true;
      throw error;
    }
  } else {
    info = await manager.consumers.add(STREAM_WORKBENCH, consumerAddConfig(config));
    created = true;
  }
  const jetstream = await client.jetstream();
  const pullConsumer = typeof jetstream.consumers?.get === 'function'
    ? await jetstream.consumers.get(STREAM_WORKBENCH, CONSUMER_DISPATCH)
    : await jetstream.pullConsumers.get(STREAM_WORKBENCH, CONSUMER_DISPATCH);
  return Object.freeze({
    durable_name: CONSUMER_DISPATCH,
    stream: STREAM_WORKBENCH,
    filter_subject: config.filter_subject,
    created,
    pullConsumer,
  });
}

function consumerAddConfig(config) {
  return {
    durable_name: config.durable_name,
    name: config.name,
    ack_policy: 'explicit',
    deliver_policy: 'all',
    ack_wait: config.ack_wait,
    max_deliver: config.max_deliver,
    filter_subject: config.filter_subject,
  };
}

function isNotFound(error) {
  if (!error) return false;
  if (error.code === 'consumer_not_found' || error.code === '404') return true;
  const text = `${error.message ?? ''}`;
  return /consumer not found|not found|404/i.test(text);
}

/**
 * Broker-side quarantine.  The frozen contract names a quarantine STREAM, not a
 * subject template, so publishing there would require inventing a subject this
 * lane does not own.  Quarantine is therefore: `term()` the message (so it can
 * never redeliver), emit a bounded audit event, and refuse once the ceiling is
 * reached instead of silently continuing.
 */
export function createQuarantine({ capacity = QUARANTINE_CEILING, onAudit = () => {} } = {}) {
  let count = 0;
  return Object.freeze({
    get count() {
      return count;
    },
    get capacity() {
      return capacity;
    },
    get atCapacity() {
      return count >= capacity;
    },
    async record(message, reason, detail = {}) {
      if (count >= capacity) {
        onAudit(Object.freeze({ type: 'quarantine.over_capacity', reason, ...detail }));
        const error = new Error(`quarantine ceiling reached at ${count}`);
        error.code = 'quarantine_full';
        error.permanent = false;
        throw error;
      }
      count += 1;
      onAudit(Object.freeze({ type: 'quarantine.recorded', reason, count, ...detail }));
      return release(message);
    },
  });
}

async function release(message) {
  if (typeof message?.term === 'function') await message.term();
  return true;
}

/**
 * Build the complete production Managed consumer: durable bind + pull loop +
 * real broker dispositions.
 *
 * The Control Plane ports are injected (`claim`, `submitResult`) because they
 * belong to `control-plane-client.mjs`; this module owns only the broker half.
 *
 * @param {{
 *   client: ManagedBrokerClient,
 *   tenantKey: string,
 *   workbenchKey: string,
 *   sessionId: string,
 *   processInstanceId: string,
 *   ports: {claim: Function, submitResult: Function, execute?: Function},
 *   onEvent?: Function,
 *   fetchOptions?: {max_messages?: number, expires?: number},
 * }} config
 */
export async function createManagedNatsConsumer({
  client,
  tenantKey,
  workbenchKey,
  sessionId,
  processInstanceId,
  ports,
  onEvent,
  fetchOptions = {},
}) {
  const binding = await ensureDurableConsumer({ client, tenantKey, workbenchKey });
  const quarantine = createQuarantine({ onAudit: onEvent });
  const pullConsumer = binding.pullConsumer;
  observe({ kind: 'bound', durable: binding.durable_name, subject: binding.filter_subject });

  const settle = async (message, disposition, detail = {}) => {
    if (!message || typeof message !== 'object') {
      const error = new Error('settle requires the broker message');
      error.code = 'settle_message_missing';
      error.permanent = true;
      throw error;
    }
    switch (disposition) {
      case 'ack':
        await message.ack();
        return;
      case 'nak':
        if (typeof message.nak === 'function') await message.nak();
        else await message.term();
        return;
      case 'term':
        await release(message);
        return;
      case 'quarantine':
        await quarantine.record(message, detail.code ?? 'quarantined', detail);
        return;
      default: {
        const error = new Error(`unknown disposition: ${disposition}`);
        error.code = 'unknown_disposition';
        error.permanent = true;
        throw error;
      }
    }
  };

  const consumer = createManagedConsumer({
    tenantKey,
    workbenchKey,
    sessionId,
    processInstanceId,
    ports: { ...ports, settle },
    onEvent,
  });

  const maxMessages = fetchOptions.max_messages ?? 1;
  const expires = fetchOptions.expires ?? DELIVERY_POLICY.ackWaitMs;

  /**
   * Pull exactly one bounded batch as an async iterable.  `fetch` (not
   * `consume`) is deliberate: bounded pulls make the phase ledger match broker
   * state, and a stopped process leaves at most one batch in flight.
   */
  async function* pull() {
    const messages = await pullConsumer.fetch({ max_messages: maxMessages, expires });
    for await (const message of messages) {
      yield {
        subject: message.subject,
        data: message.data,
        // The broker-level message id is the publisher's `Nats-Msg-Id` header, NOT
        // the stream sequence: `message_id` is frozen to `dispatch_id`, and a
        // sequence number would break that identity on every publish. When the
        // header is absent the body's own `message_id`/`dispatch_id` is used by
        // the parser, which then asserts it equals `dispatch_id`.
        messageId: message.headers?.get?.('Nats-Msg-Id'),
        reportPhase: (phase, dispatch_id) => measuring() && observe({ kind: 'phase', phase, dispatch_id, sequence: message.info.streamSequence }),
        ack: async () => {
          if (!measuring()) return message.ack();
          if (!await message.ackAck()) throw new Error('No JetStream ack confirmation');
        },
        nak: () => message.nak(),
        term: () => message.term(),
        deliveryCount: message.info?.deliveryCount ?? 1,
      };
    }
  }

  return Object.freeze({
    consumer,
    binding,
    quarantine,
    pull,
    durableName: CONSUMER_DISPATCH,
    async run({ maxMessages: limit = 1 } = {}) {
      return consumer.run({ pull: pull(), maxMessages: limit });
    },
    close: () => client.close(),
  });
}

/** Re-exported so callers need a single import for typed failures. */
export { NatsUnavailableError };
