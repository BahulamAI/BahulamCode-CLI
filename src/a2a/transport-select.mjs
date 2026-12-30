import { measureSelection } from './lab/telemetry.mjs';
/**
 * Managed transport selection — the production wiring for the JetStream inbox (F-08).
 *
 * The Gate 3 adapter existed but nothing called it, so Managed mode could never use
 * NATS. This module is the entry point production code uses, and it preserves the
 * AC-19 property: the `nats` module is reachable ONLY through a dynamic import inside
 * `resolveTransport`, never at module top level. `--local` therefore never loads it,
 * and works when the module is absent AND unresolvable.
 *
 * Selection rules:
 *   * `local` → no transport at all (returns null). Local mode must not touch a broker.
 *   * `managed` + transport `nats` → lazy-load the adapter; if the module is missing,
 *     the typed `nats_unavailable` error propagates so the caller can decide between
 *     HTTP fallback and a visible pending state. It must never silently degrade to
 *     direct execution.
 *   * `managed` + transport `http` → no NATS load.
 */

/**
 * @typedef {Object} TransportContext
 * @property {'local'|'managed'} mode
 * @property {'nats'|'http'} transport
 */

/**
 * Resolve the transport for this runtime.
 *
 * @param {TransportContext} context
 * @returns {Promise<object|null>} the adapter, or null when no broker is used
 */
export async function resolveTransport(context) {
  if (!context || typeof context !== 'object') {
    const error = new Error('transport context is required');
    error.code = 'transport_context_missing';
    throw error;
  }

  const { mode, transport } = context;

  if (mode === 'local') {
    measureSelection('local');
    // Local mode is broker-free by contract (AC-01/AC-19).
    return null;
  }

  if (mode !== 'managed') {
    const error = new Error(`unknown execution mode: ${String(mode)}`);
    error.code = 'unknown_execution_mode';
    throw error;
  }

  if (transport === 'http') {
    measureSelection('http');
    // HTTP A2A path: no broker. Returns null so callers skip the inbox entirely.
    return null;
  }

  if (transport !== 'nats') {
    const error = new Error(`unknown transport: ${String(transport)}`);
    error.code = 'unknown_transport';
    throw error;
  }

  // Lazy: this is the only place `nats-transport` is imported, so `--local` and the
  // http path never pay its cost. The adapter itself lazily imports `nats`.
  measureSelection('nats');
  const adapter = await import('./nats-transport.mjs');
  // Touch the lazy loader so a missing module fails HERE, with a typed error, rather
  // than deeper in the delivery path.
  await adapter.loadNats();
  return adapter;
}

/**
 * Whether a transport failure is safe to recover by falling back to HTTP.
 * Only ambiguity qualifies; permanent failures never do (AC-09).
 *
 * @param {{code?: string}} error
 * @returns {boolean}
 */
export function isFallbackEligible(error) {
  if (!error || typeof error !== 'object') return false;
  return error.code === 'ambiguous';
}
