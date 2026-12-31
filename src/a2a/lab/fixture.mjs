/**
 * Bounded local fixture executor — SYNTHETIC, clearly labelled.
 *
 * The Managed consumer needs a task body to run between claim and result so the
 * ordering proof (pull → claim → execute → result → ack) has something real to
 * order.  It must never become a shell: a broker message is untrusted input, and
 * a dispatch body that could name a command would turn the durable consumer into
 * a remote-execution surface.
 *
 * So the executor is a pure function over a *closed* operation set:
 *
 *   * `echo`    — returns the bounded, sanitised instruction summary
 *   * `digest`  — returns the sha256 of the canonical instruction
 *   * `noop`    — returns a constant
 *
 * Every output is deterministic and bounded (no clock, no randomness, no I/O),
 * which is what makes the fenced result digest reproducible across a replay.
 *
 * The result payload always carries `synthetic: true` and the lab scope marker so
 * no downstream reader can mistake fixture output for real work.
 */

import { sha256Hex } from './contract.mjs';

/** Hard bound on how much instruction text a fixture result may echo. */
export const MAX_ECHO_CHARS = 512;

/** The closed operation set.  Anything else is a permanent failure. */
export const OPERATIONS = Object.freeze(['echo', 'digest', 'noop']);

/** Marker attached to every synthetic result, required by the lab contract. */
export const SYNTHETIC_MARKER = 'bahulam-lab/synthetic-fixture';

/**
 * Normalise an untrusted instruction string into a bounded, single-line summary.
 * Control characters are stripped so a result can never inject terminal escapes.
 */
export function boundedInstruction(instruction, limit = MAX_ECHO_CHARS) {
  const text = typeof instruction === 'string' ? instruction : '';
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

/**
 * Execute one bounded fixture operation.
 *
 * @param {{identity: {dispatch_id: string, attempt_id: string}, instruction?: string,
 *          operation?: string, payload?: Record<string, unknown>}} dispatch
 * @returns {{ok: true, payload: Record<string, unknown>, digest: string} |
 *           {ok: false, code: string, permanent: boolean}}
 */
export function executeFixture(dispatch) {
  // Only an ABSENT operation defaults. An explicit `null`/''/non-string is a
  // refusal: silently coercing it to the default would execute a task the
  // dispatch did not ask for.
  const operation = dispatch?.operation === undefined ? 'digest' : dispatch.operation;
  if (!OPERATIONS.includes(operation)) {
    return { ok: false, code: 'fixture_operation_unknown', permanent: true };
  }
  const instruction = boundedInstruction(dispatch?.instruction, MAX_ECHO_CHARS);
  const payload = {
    synthetic: true,
    marker: SYNTHETIC_MARKER,
    operation,
    dispatch_id: dispatch?.identity?.dispatch_id ?? null,
    attempt_id: dispatch?.identity?.attempt_id ?? null,
    ...(operation === 'echo' ? { echo: instruction } : {}),
    ...(operation === 'noop' ? { value: 'noop' } : {}),
    ...(operation === 'digest' ? { instruction_digest: sha256Hex(instruction) } : {}),
  };
  return { ok: true, payload, digest: sha256Hex(payload) };
}

/**
 * Build the dispatch input for `executeFixture` from a parsed dispatch.  The
 * operation is taken from an explicit allowlist, never from the raw body's
 * arbitrary keys.
 */
export function fixtureInput(dispatch, { operation = 'digest' } = {}) {
  return {
    identity: dispatch.identity,
    instruction: dispatch.instruction,
    operation,
  };
}
