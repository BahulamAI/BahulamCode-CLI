/**
 * Record / event shapes for the cli emission core (interface-lock
 * `emission-contract/v1.0`, frozen at interface_lock_sha256
 * 5eb7916472c539e62ab2bca1eba257e45f8a10d3d14b08bb715daaf6170f9b30).
 *
 * Field names below are the LOCKED field names verbatim (GAP-01..GAP-14,
 * `new_events`, chunk-channel/v1 wire envelope, wrapper-exec-response/v1).
 * The transcript line envelope is {ts, kind, ...} where `kind` doubles as
 * the replay discriminator; for B_registry_row the locked semantic `kind`
 * (orchestrator|repository) IS the discriminator (registry-row/v1
 * base_row_shape).
 */

export const EMISSION_CONTRACT_VERSION = 'v1.0';

export const RECORD_KINDS = Object.freeze({
  A_INIT: 'A_init',
  B_REGISTRY_ROW: 'B_registry_row',
  C_AGENT_CARD: 'C_agent_card',
  D_A2A_MESSAGE: 'D_a2a_message',
  E_SANDBOX: 'E_sandbox',
  F_RESULT: 'F_result',
  G_DEP_RECOVERY: 'G_dep_recovery',
  H_OOM: 'H_oom',
  I_RUN: 'I_run',
  J_CONTRACT: 'J_contract',
  K_TRANSCRIPT: 'K_transcript',
  USER: 'USER',
});

export const EVENT_KINDS = Object.freeze({
  TOOL_CALL_STARTED: 'tool-call.started',
  TOOL_CALL_OUTPUT_CHUNK: 'tool-call.output_chunk',
  DEP_INSTALL_OUTPUT_CHUNK: 'dep.install_output_chunk',
});

export const CHUNK_KIND = 'output_chunk';

export const B_ROW_KINDS = Object.freeze(['orchestrator', 'repository']);

export const B_ROOT_KINDS = Object.freeze(['repository', 'standalone', 'documentation']);

export const F_STATUS_VALUES = Object.freeze(['pass', 'fail', 'not-run', 'unsupported']);

export const H_OOM_PHASES = Object.freeze(['detected', 'bumping', 'retrying', 'recovered', 'fail_fast']);

export const I_TERMINAL_REASONS = Object.freeze([
  'success',
  'fail_fast_oom',
  'capped_retries',
  'timeout_cli',
  'owner_abort',
  'infra_error',
]);

export const USER_SOURCES = Object.freeze(['prompt', 'arg', 'stdin']);

export const CHUNK_CHANNELS = Object.freeze(['stdout', 'stderr']);

export const CHUNK_FLUSH = 'line';

export const CLI_DEADLINE_MS = 180000;

export const SANDBOX_TTL_SECONDS = 600;

export const OOM_BUMP_TARGET_MIB = 1024;

export const RUN_STORAGE_MODE = 'in_memory';

export const DEFAULT_SANDBOX_IMAGE = 'python:3.11-slim';

export const CHUNK_PAYLOAD_RECOMMENDED_MAX_BYTES = 8192;

export const D_PAYLOAD_JSON_MAX_BYTES = 4096;

/**
 * Build a transcript record line: {ts, kind, ...fields}.
 * For B_registry_row the semantic kind (orchestrator|repository) is passed as
 * `kind`: `makeRecord('orchestrator', items)` produces the B line.
 */
export function makeRecord(kind, fields) {
  return { ts: fields.ts, kind, ...fields };
}

export function deriveToolCallOutputChunkEvent(wireEnvelope) {
  const ts = wireEnvelope.ts;
  const call_id = wireEnvelope.tool_call_id ?? null;
  const stream = wireEnvelope.channel ?? null;
  const chunk = wireEnvelope.payload ?? null;
  return { ts, call_id, stream, chunk };
}