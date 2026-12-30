/**
 * Managed durable pull loop.
 *
 * This is the consumer the Wave 1 trace proved did not exist: the transport had a
 * loader, a policy constant and a classifier, and nothing that connected,
 * pulled, validated, claimed, executed, submitted a fenced result and acked.
 *
 * The loop is a **phase machine**, not a sequence of awaits.  Every disposition
 * (ack, nak, term, quarantine) asserts the phase it is allowed to happen in, so
 * "ack before the result was durably recorded" is impossible by construction
 * rather than by review.  `V/terminal/b4.py` and the Node unit tests drive the
 * same machine with a stub broker.
 *
 * Ordering contract (B4):
 *
 *   pulled ──claim──▶ claimed ──execute──▶ executed ──submit──▶ result_confirmed ──▶ acked
 *
 * A claim that is denied or unfenced terminates before execution, so a stale or
 * missing fence executes exactly zero tasks.
 *
 * All I/O is injected.  Production wires the real broker (via `nats-transport`)
 * and the real Control Plane client; tests inject fakes.  No adapter here opens
 * a socket or reads a credential.
 */

import { EventEmitter } from 'node:events';
import {
  ContractError,
  CONSUMER_DISPATCH,
  STREAM_WORKBENCH,
  durableConsumerConfig,
  fencedResult,
  fencedResultRequest,
  parseDispatchMessage,
  resultConfirmation,
  scopedReceipt,
  subjectDispatch,
} from './contract.mjs';
import { executeFixture, fixtureInput } from './fixture.mjs';
import { claimSubscription } from './client.mjs';

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

/** Ordered delivery phases.  Index order IS the required order. */
export const PHASES = Object.freeze([
  'pulled',
  'claimed',
  'executed',
  'result_confirmed',
  'acked',
]);

/** Terminal phases that do not end in an ack. */
export const TERMINAL_PHASES = Object.freeze(['naked', 'termed', 'quarantined']);

/** Minimum phase required before a disposition is legal. */
export const DISPOSITION_REQUIREMENTS = Object.freeze({
  ack: 'result_confirmed',
  nak: 'pulled',
  term: 'pulled',
  quarantine: 'pulled',
});

function phaseIndex(phase) {
  return PHASES.indexOf(phase);
}

/** True when `phase` is at least `required` in the frozen order. */
export function phaseAtLeast(phase, required) {
  const a = phaseIndex(phase);
  const r = phaseIndex(required);
  if (a < 0 || r < 0) return false;
  return a >= r;
}

/**
 * Typed ordering violation.  This is the error the negative control asserts:
 * acking at `executed` (i.e. before the fenced result was confirmed) throws.
 */
export class OrderingViolation extends Error {
  constructor(phase, disposition, required) {
    super(`refusing to ${disposition} at phase ${phase}: requires phase ${required}`);
    this.name = 'OrderingViolation';
    this.code = 'ack_before_result';
    this.permanent = true;
    this.phase = phase;
    this.disposition = disposition;
    this.required = required;
  }
}

/**
 * One delivery's phase ledger.  Advances only forward, and records why it
 * stopped so a report can state a cause instead of "it did not work".
 */
export class DeliveryState {
  constructor({ subject, messageId }) {
    this.subject = subject;
    this.messageId = messageId;
    this.phase = 'pulled';
    this.history = [{ phase: 'pulled', at: 'pull' }];
    this.reason = null;
    this.executed = 0;
    this.result = null;
    this.confirmation = null;
    this.binding = null;
  }

  /** Advance to `phase`; refuses to move backwards or to skip. */
  advance(phase, at) {
    const current = phaseIndex(this.phase);
    const next = phaseIndex(phase);
    if (next !== current + 1) {
      const error = new Error(`illegal phase transition ${this.phase} -> ${phase}`);
      error.code = 'illegal_phase_transition';
      error.permanent = true;
      throw error;
    }
    this.phase = phase;
    this.history.push({ phase, at: at ?? phase });
  }

  /** Mark a terminal non-ack end. */
  stop(phase, reason) {
    this.phase = phase;
    this.reason = reason;
    this.history.push({ phase, at: reason });
  }

  /**
   * Assert a disposition is legal in the current phase.
   * @param {'ack'|'nak'|'term'|'quarantine'} disposition
   */
  assertDisposition(disposition) {
    const required = DISPOSITION_REQUIREMENTS[disposition];
    if (!required) {
      const error = new Error(`unknown disposition: ${disposition}`);
      error.code = 'unknown_disposition';
      error.permanent = true;
      throw error;
    }
    if (!phaseAtLeast(this.phase, required)) {
      throw new OrderingViolation(this.phase, disposition, required);
    }
  }
}

// ---------------------------------------------------------------------------
// Consumer
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} ConsumerPorts
 * @property {(dispatch: object) => Promise<Record<string, unknown>>} claim
 *   Control Plane claim. Returns the raw claim receipt (must carry `fence`).
 * @property {(result: object) => Promise<Record<string, unknown>>} submitResult
 *   Fenced result submission. Returns the durable receipt.
 * @property {(message: object, disposition: string, detail?: object) => Promise<void>} settle
 *   Broker disposition: ack/nak/term/quarantine. Must be called last.
 * @property {(dispatch: object) => Promise<object>} [execute]
 *   Fixture executor. Defaults to the bounded synthetic fixture.
 */

/**
 * Create one durable consumer session.
 *
 * @param {{
 *   tenantKey: string,
 *   workbenchKey: string,
 *   sessionId: string,
 *   processInstanceId: string,
 *   ports: ConsumerPorts,
 *   onEvent?: (event: Record<string, unknown>) => void,
 * }} config
 */
export function createManagedConsumer({
  tenantKey,
  workbenchKey,
  sessionId,
  processInstanceId,
  ports,
  onEvent,
}) {
  if (!ports || typeof ports.claim !== 'function' || typeof ports.submitResult !== 'function' || typeof ports.settle !== 'function') {
    const error = new Error('managed consumer requires claim, submitResult and settle ports');
    error.code = 'consumer_ports_missing';
    error.permanent = true;
    throw error;
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    const error = new Error('managed consumer requires a per-session identity');
    error.code = 'consumer_session_missing';
    error.permanent = true;
    throw error;
  }

  const config = durableConsumerConfig({ subject: subjectDispatch(tenantKey, workbenchKey) });
  const execute = ports.execute ?? ((dispatch) => executeFixture(fixtureInput(dispatch)));
  const emitter = new EventEmitter();
  if (typeof onEvent === 'function') emitter.on('event', onEvent);

  let releaseSubscription = null;
  let started = false;

  const emit = (event) => {
    emitter.emit('event', Object.freeze({ ...event, at: new Date().toISOString() }));
  };

  /** Bind the single subscription slot.  A second call throws. */
  function start() {
    if (started) {
      const error = new Error('managed consumer is already started');
      error.code = 'duplicate_subscription';
      error.permanent = true;
      throw error;
    }
    releaseSubscription = claimSubscription({
      stream: STREAM_WORKBENCH,
      durable: config.durable_name,
      sessionId,
    });
    started = true;
    emit({
      type: 'consumer.started',
      stream: STREAM_WORKBENCH,
      durable: config.durable_name,
      sessionId,
      processInstanceId,
      filterSubject: config.filter_subject,
    });
  }

  function stop() {
    if (releaseSubscription) releaseSubscription();
    releaseSubscription = null;
    started = false;
  }

  /**
   * Process exactly one pulled message through the whole order.
   *
   * @param {{subject: string, data: Uint8Array|string, messageId?: string}} message
   * @returns {Promise<{phase: string, reason: string|null, executed: number, acked: boolean}>}
   */
  async function deliver(message) {
    const state = new DeliveryState({ subject: message?.subject, messageId: message?.messageId });
    emit({ type: 'delivery.pulled', subject: state.subject, messageId: state.messageId });

    // ---- validate -------------------------------------------------------
    let dispatch;
    try {
      dispatch = parseDispatchMessage(message);
    } catch (error) {
      const permanent = error instanceof ContractError ? error.permanent : false;
      state.stop(permanent ? 'quarantined' : 'naked', error.code ?? 'malformed_dispatch');
      await ports.settle(message, permanent ? 'quarantine' : 'nak', {
        code: error.code ?? 'malformed_dispatch',
      });
      emit({ type: 'delivery.rejected', code: error.code ?? 'malformed_dispatch', disposition: permanent ? 'quarantine' : 'nak' });
      return finish(state);
    }

    const report = (phase) => message.reportPhase?.(phase, dispatch.identity.dispatch_id);
    report('pulled');
    // ---- claim ----------------------------------------------------------
    let receipt;
    try {
      const response = await ports.claim(dispatch);
      receipt = scopedReceipt(response, {
        tenant_id: dispatch.identity.tenant_id,
        dispatch_id: dispatch.identity.dispatch_id,
        attempt_id: dispatch.identity.attempt_id,
        process_instance_id: processInstanceId,
      });
    } catch (error) {
      const permanent = error instanceof ContractError ? error.permanent : false;
      state.stop(permanent ? 'termed' : 'naked', error.code ?? 'claim_failed');
      // A stale or unfenced claim is TERMINATED, not redelivered: retrying an
      // authorization failure would let the same message re-enter execution.
      await ports.settle(message, permanent ? 'term' : 'nak', { code: error.code ?? 'claim_failed' });
      emit({ type: 'delivery.claim_refused', code: error.code ?? 'claim_failed', executed: 0 });
      return finish(state);
    }
    state.binding = receipt.binding;
    state.advance('claimed', 'claim');
    report('claimed');
    emit({
      type: 'delivery.claimed',
      dispatchId: dispatch.identity.dispatch_id,
      fence: receipt.binding.fence,
      processInstanceId: receipt.binding.process_instance_id,
    });

    // ---- execute (bounded local fixture) --------------------------------
    const outcome = await execute(dispatch);
    state.executed += 1;
    if (!outcome || outcome.ok !== true) {
      state.stop(outcome?.permanent === false ? 'naked' : 'quarantined', outcome?.code ?? 'fixture_failed');
      await ports.settle(message, outcome?.permanent === false ? 'nak' : 'quarantine', {
        code: outcome?.code ?? 'fixture_failed',
      });
      emit({ type: 'delivery.failed', code: outcome?.code ?? 'fixture_failed', executed: state.executed });
      return finish(state);
    }
    state.advance('executed', 'fixture');
    report('executed');

    // ---- fenced result --------------------------------------------------
    let result;
    let request;
    try {
      result = fencedResult({
        identity: dispatch.identity,
        binding: state.binding,
        terminal: true,
        payloadDigest: outcome.digest,
        artifactRef: outcome.artifactRef ?? null,
      });
      request = fencedResultRequest(result);
    } catch (error) {
      state.stop('termed', error.code ?? 'result_contract_invalid');
      await ports.settle(message, 'term', { code: error.code ?? 'result_contract_invalid' });
      emit({ type: 'delivery.result_refused', code: error.code ?? 'result_contract_invalid' });
      return finish(state);
    }

    let confirmation;
    try {
      const response = await ports.submitResult(request);
      confirmation = resultConfirmation(response, {
        dispatch_id: dispatch.identity.dispatch_id,
        fence: state.binding.fence,
      });
    } catch (error) {
      // No durable confirmation means NO ack.  Redelivery is the safe outcome:
      // the executor re-claims and the server dedupes on message_id.
      state.stop('naked', error.code ?? 'result_not_durable');
      await ports.settle(message, 'nak', { code: error.code ?? 'result_not_durable' });
      emit({ type: 'delivery.result_unconfirmed', code: error.code ?? 'result_not_durable' });
      return finish(state);
    }
    state.result = result;
    state.confirmation = confirmation;
    state.advance('result_confirmed', 'result');
    emit({
      type: 'delivery.result_confirmed',
      dispatchId: dispatch.identity.dispatch_id,
      fence: confirmation.fence,
      duplicate: confirmation.duplicate,
    });

    // ---- ack (only now) -------------------------------------------------
    state.assertDisposition('ack');
    await ports.settle(message, 'ack', { fence: state.binding.fence });
    state.advance('acked', 'ack');
    report('acked');
    emit({ type: 'delivery.acked', dispatchId: dispatch.identity.dispatch_id, fence: state.binding.fence });

    return finish(state);
  }

  function finish(state) {
    return Object.freeze({
      phase: state.phase,
      reason: state.reason,
      executed: state.executed,
      acked: state.phase === 'acked',
      fence: state.binding?.fence ?? null,
      history: state.history.map((entry) => entry.phase),
    });
  }

  /**
   * Run the pull loop until `maxMessages` deliveries have been handled or the
   * iterator is exhausted.  `pull` is the only broker-facing port; it yields
   * messages one at a time so the phase ledger matches the real order.
   *
   * @param {{pull: () => AsyncIterable<object>|Iterable<object>, maxMessages?: number}} source
   */
  async function run({ pull, maxMessages = 1 }) {
    if (!started) start();
    const results = [];
    if (!pull || typeof pull[Symbol.asyncIterator] !== 'function' && typeof pull[Symbol.iterator] !== 'function') {
      const error = new Error('run requires an iterable pull source');
      error.code = 'consumer_pull_missing';
      error.permanent = true;
      throw error;
    }
    for await (const message of pull) {
      results.push(await deliver(message));
      if (results.length >= maxMessages) break;
    }
    return results;
  }

  return Object.freeze({
    config,
    durableName: CONSUMER_DISPATCH,
    sessionId,
    deliver,
    run,
    start,
    stop,
    on: (name, listener) => emitter.on(name, listener),
  });
}
