/**
 * Pinned emission-contract v1.0 schema (interface-lock `emission-contract/v1.0`).
 *
 * All required/enum/type rules for the records A-K + USER, the events
 * tool-call.started / tool-call.output_chunk / dep.install_output_chunk and
 * the J/K completion fields. The validator (validator.mjs) applies these
 * rules deterministically; a J record is `schema_valid:true` only with an
 * empty `validation_errors[]`.
 */

import {
  EMISSION_CONTRACT_VERSION,
  RECORD_KINDS,
  B_ROW_KINDS,
  B_ROOT_KINDS,
  F_STATUS_VALUES,
  H_OOM_PHASES,
  I_TERMINAL_REASONS,
  USER_SOURCES,
  CHUNK_CHANNELS,
  CHUNK_FLUSH,
} from '../events/records.mjs';

export const SCHEMA = Object.freeze({
  emission_contract: EMISSION_CONTRACT_VERSION,
  pinned_at_interface_lock_sha256: '5eb7916472c539e62ab2bca1eba257e45f8a10d3d14b08bb715daaf6170f9b30',
  envelope: {
    ts: { type: 'string', format: 'date-time', required: true },
  },
  records: {
    [RECORD_KINDS.A_INIT]: {
      fields: {
        probe_url: { type: 'string' },
        probe_http_status: { type: 'integer' },
        peer_token_issued: { type: 'boolean' },
        agents_started_count: { type: 'integer' },
        agents_total_count: { type: 'integer' },
      },
    },
    [RECORD_KINDS.B_REGISTRY_ROW]: {
      discriminatesOn: 'kind',
      fields: {
        id: { type: 'string', required: true },
        kind: { type: 'enum', values: [...B_ROW_KINDS], required: true },
        agent_slug: { type: 'string', required: true },
        agent_card_url: { type: 'string', required: true },
        runtime: { type: 'string', required: true },
        transport: { type: 'string', required: true },
        root_kind: { type: 'enum', values: [...B_ROOT_KINDS], required: true },
        access: { type: 'string', required: true },
        sandbox_id: { type: 'string', required: true },
        project_root: { type: 'string' },
        project_hash: { type: 'string' },
        host_pid: { type: 'integer' },
        started_at: { type: 'string', format: 'date-time' },
        health_last_verified: { type: 'string', format: 'date-time' },
      },
    },
    [RECORD_KINDS.C_AGENT_CARD]: {
      fields: {
        skills: {
          type: 'array',
          required: true,
          items: {
            fields: {
              id: { type: 'string', required: true },
              name: { type: 'string', required: true },
              tags: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        capabilities: {
          type: 'object',
          required: true,
          fields: {
            streaming: { type: 'boolean', required: true },
            pushNotifications: { type: 'boolean', required: true },
            extensions: { type: 'array', required: true },
            extendedAgentCard: { type: 'boolean' },
          },
        },
      },
    },
    [RECORD_KINDS.D_A2A_MESSAGE]: {
      fields: {
        message_id: { type: 'string' },
        response_to_message_id: { type: 'string' },
        from_agent: { type: 'string' },
        to_agent: { type: 'string' },
        payload_json: { type: 'string', maxBytes: 4096 },
      },
    },
    [RECORD_KINDS.E_SANDBOX]: {
      fields: {
        active_call_id: { type: 'string' },
        active_command_summary: { type: 'string' },
        active_since_ts: { type: 'string', format: 'date-time' },
        ttl_seconds: { type: 'constant', value: 600, required: true },
        image: { type: 'constant', value: 'python:3.11-slim', required: true },
        cpu: { type: 'string' },
        memory_mib: { type: 'integer', required: true },
        state: { type: 'enum', values: ['provisioned', 'active', 'idle', 'destroyed'] },
      },
    },
    [RECORD_KINDS.F_RESULT]: {
      fields: {
        call_id: { type: 'string', required: true },
        parent_message_id: { type: 'string', required: true },
        agent_slug: { type: 'string', required: true },
        sandbox_id: { type: ['string', 'null'], required: true },
        command: { type: 'string', required: true },
        started_at: { type: 'string', format: 'date-time', required: true },
        duration_ms: { type: 'integer', required: true },
        exit_code: { type: ['integer', 'null'] },
        status: { type: 'enum', values: [...F_STATUS_VALUES], required: true },
        stdout_bytes: { type: 'integer', required: true },
        stderr_bytes: { type: 'integer', required: true },
        stdout_truncated: { type: 'boolean', required: true },
        stderr_truncated: { type: 'boolean', required: true },
        stdout_tail_16k: { type: 'string', required: true },
        stderr_tail_16k: { type: 'string', required: true },
        attempt: { type: 'integer', required: true },
        bump_to_memory_mib: { type: ['integer', 'null'], required: true },
      },
    },
    [RECORD_KINDS.G_DEP_RECOVERY]: {
      fields: {
        call_id: { type: 'string', required: true },
        parent_message_id: { type: 'string', required: true },
        max_attempts: { type: 'integer', required: true },
        attempt: { type: 'integer', required: true },
        duration_ms: { type: 'integer' },
        'dep.install_output_chunk': {
          type: 'object',
          fields: {
            ts: { type: 'string', format: 'date-time', required: true },
            call_id: { type: 'string', required: true },
            chunk: { type: 'string', required: true },
          },
        },
      },
    },
    [RECORD_KINDS.H_OOM]: {
      fields: {
        call_id: { type: 'string', required: true },
        parent_message_id: { type: 'string', required: true },
        phase: { type: 'enum', values: [...H_OOM_PHASES], required: true },
        evidence_path: { type: 'string' },
        bump_to_memory_mib: { type: 'constant', value: 1024, required: true },
      },
    },
    [RECORD_KINDS.I_RUN]: {
      fields: {
        run_id: { type: 'string', required: true },
        terminal_reason: { type: 'enum', values: [...I_TERMINAL_REASONS], required: true },
        exit_code: { type: 'integer' },
        cli_deadline_ms: { type: 'constant', value: 180000, required: true },
        storage_mode: { type: 'constant', value: 'in_memory', required: true },
        task_summary: { type: 'string' },
      },
    },
    [RECORD_KINDS.J_CONTRACT]: {
      fields: {
        file_path: { type: 'string', required: true },
        schema_valid: { type: 'boolean', required: true },
        validation_errors: { type: 'array', items: { type: 'object' }, required: true },
        payload_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$', required: true },
        event_count: { type: 'integer', required: true },
      },
    },
    [RECORD_KINDS.K_TRANSCRIPT]: {
      fields: {
        transcript_path: { type: 'string', required: true },
        format: { type: 'constant', value: 'jsonl', required: true },
        event_count: { type: 'integer', required: true },
        size_bytes: { type: 'integer', required: true },
      },
    },
    [RECORD_KINDS.USER]: {
      fields: {
        kind: { type: 'constant', value: 'USER', required: true },
        run_id: { type: 'string', required: true },
        text: { type: 'string', required: true },
        source: { type: 'enum', values: [...USER_SOURCES], required: true },
      },
    },
  },
  events: {
    'tool-call.started': {
      fields: {
        call_id: { type: 'string', required: true },
        parent_message_id: { type: 'string', required: true },
        agent_slug: { type: 'string', required: true },
        sandbox_id: { type: ['string', 'null'] },
        command: { type: 'string', required: true },
        timeout_ms: { type: 'integer', required: true },
      },
    },
    'tool-call.output_chunk': {
      fields: {
        kind: { type: 'constant', value: 'output_chunk', required: true },
        channel: { type: 'enum', values: [...CHUNK_CHANNELS], required: true },
        run_id: { type: 'string', required: true },
        agent_id: { type: 'string', required: true },
        tool_call_id: { type: 'string', required: true },
        seq: { type: 'integer', required: true },
        payload: { type: 'string', required: true },
        flush: { type: 'constant', value: CHUNK_FLUSH, required: true },
      },
    },
    'dep.install_output_chunk': {
      fields: {
        call_id: { type: 'string', required: true },
        chunk: { type: 'string', required: true },
      },
    },
  },
});

export function recordShapeNames() {
  return Object.keys(SCHEMA.records);
}

export function eventShapeNames() {
  return Object.keys(SCHEMA.events);
}