/**
 * cli emission core — central typed event bus + records A-K + USER.
 *
 * This module owns the emission surface defined by the frozen interface lock
 * (`emission-contract/v1.0`, `chunk-channel/v1`) at interface_lock_sha256
 * 5eb7916472c539e62ab2bca1eba257e45f8a10d3d14b08bb715daaf6170f9b30.
 */

export { EventBus } from './bus.mjs';
export { EmissionCore, nowIsoTimestamp } from './emission.mjs';
export { Redactor, defaultRedactor, REDACTION_MARKER } from './redaction.mjs';
export * from './records.mjs';