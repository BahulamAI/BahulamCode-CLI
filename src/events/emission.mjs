/**
 * Emission core — the central typed event bus + emission framework for the
 * run lifecycle. Owns records A-K + USER and the tool-call.started /
 * output_chunk / dep.install_output_chunk events (interface-lock
 * `emission-contract/v1.0` + chunk-channel/v1).
 *
 * Guarantees:
 *  - Every record/event is deep-redacted (AC-B5) BEFORE any sink sees it.
 *  - Every emission is delivered to BOTH the in-process bus and, when a
 *    transcript writer is attached, the per-run transcript.jsonl with
 *    per-line flush (one O_APPEND write per line — no partial lines).
 *  - Bus listener errors never propagate into emitters (bus 'error' topic);
 *    transcript-writer sink errors DO propagate (zero-loss guarantee is
 *    explicit and loud, never silent).
 */

import { EventBus } from './bus.mjs';
import { Redactor, defaultRedactor } from './redaction.mjs';
import {
  EVENT_KINDS,
  RECORD_KINDS,
  CHUNK_KIND,
  CHUNK_FLUSH,
  deriveToolCallOutputChunkEvent,
} from './records.mjs';

function nowIso() {
  return new Date().toISOString();
}

export class EmissionCore {
  #bus;
  #redactor;
  #writer;
  #eventCount = 0;

  /**
   * @param {object} [options]
   * @param {EventBus} [options.bus]
   * @param {Redactor} [options.redactor]
   * @param {import('../contract/transcript-writer.mjs').TranscriptWriter} [options.transcriptWriter]
   *   When set, the core does NOT own the writer (caller owns close/finalize).
   */
  constructor(options = {}) {
    this.#bus = options.bus instanceof EventBus ? options.bus : new EventBus();
    this.#redactor = options.redactor instanceof Redactor ? options.redactor : defaultRedactor;
    this.#writer = options.transcriptWriter || null;
  }

  get bus() {
    return this.#bus;
  }

  get redactor() {
    return this.#redactor;
  }

  get eventCount() {
    return this.#eventCount;
  }

  on(topic, listener) {
    this.#bus.on(topic, listener);
    return this;
  }

  off(topic, listener) {
    this.#bus.off(topic, listener);
    return this;
  }

  #emitLine(line, topic) {
    this.#eventCount += 1;
    const redacted = this.#redactor.deep(line);
    this.#bus.emit('record', { record: redacted });
    if (topic) {
      this.#bus.emit(topic, topic.startsWith('record.') ? { record: redacted } : redacted);
    }
    if (this.#writer) this.#writer.write(redacted);
    return redacted;
  }

  #buildRecord(kind, fields, ts) {
    const line = {};
    line.ts = ts || nowIso();
    if (kind !== null) line.kind = kind;
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) line[key] = value;
    }
    return line;
  }

  // ---------------------------------------------------------------- events

  toolCallStarted({ ts, call_id, parent_message_id, agent_slug, sandbox_id, command, timeout_ms = 180000 }) {
    return this.#emitLine(
      this.#buildRecord(
        null,
        { ts, call_id, parent_message_id, agent_slug, sandbox_id, command, timeout_ms },
        ts,
      ),
      EVENT_KINDS.TOOL_CALL_STARTED,
    );
  }

  toolCallOutputChunk({ ts, channel, run_id, agent_id, tool_call_id, seq, payload, flush = CHUNK_FLUSH }) {
    const line = this.#buildRecord(
      CHUNK_KIND,
      { ts, channel, run_id, agent_id, tool_call_id, seq, payload, flush },
      ts,
    );
    const emitted = this.#emitLine(line, `record.${CHUNK_KIND}`);
    this.#bus.emit(EVENT_KINDS.TOOL_CALL_OUTPUT_CHUNK, deriveToolCallOutputChunkEvent(emitted));
    return emitted;
  }

  depInstallOutputChunk({ ts, call_id, chunk }) {
    return this.#emitLine(this.#buildRecord(null, { ts, call_id, chunk }, ts), EVENT_KINDS.DEP_INSTALL_OUTPUT_CHUNK);
  }

  // ---------------------------------------------------------------- records

  init({ ts, probe_url, probe_http_status, peer_token_issued, agents_started_count, agents_total_count }) {
    return this.#emitLine(
      this.#buildRecord(
        RECORD_KINDS.A_INIT,
        { probe_url, probe_http_status, peer_token_issued, agents_started_count, agents_total_count },
        ts,
      ),
      `record.${RECORD_KINDS.A_INIT}`,
    );
  }

  registryRow({ ts, id, kind, agent_slug, agent_card_url, runtime, transport, root_kind, access, sandbox_id, project_root, project_hash, host_pid, started_at, health_last_verified }) {
    const line = { ts: ts || nowIso(), kind, id, agent_slug, agent_card_url, runtime, transport, root_kind, access, sandbox_id };
    if (project_root !== undefined) line.project_root = project_root;
    if (project_hash !== undefined) line.project_hash = project_hash;
    if (host_pid !== undefined) line.host_pid = host_pid;
    if (started_at !== undefined) line.started_at = started_at;
    if (health_last_verified !== undefined) line.health_last_verified = health_last_verified;
    return this.#emitLine(line, `record.${RECORD_KINDS.B_REGISTRY_ROW}`);
  }

  agentCard({ ts, skills, capabilities }) {
    return this.#emitLine(
      this.#buildRecord(RECORD_KINDS.C_AGENT_CARD, { skills, capabilities }, ts),
      `record.${RECORD_KINDS.C_AGENT_CARD}`,
    );
  }

  a2aMessage({ ts, message_id, response_to_message_id, from_agent, to_agent, payload_json }) {
    const fields = { message_id, response_to_message_id, from_agent, to_agent, payload_json };
    for (const key of Object.keys(fields)) {
      if (fields[key] === undefined) delete fields[key];
    }
    return this.#emitLine(
      this.#buildRecord(RECORD_KINDS.D_A2A_MESSAGE, fields, ts),
      `record.${RECORD_KINDS.D_A2A_MESSAGE}`,
    );
  }

  sandbox({ ts, active_call_id, active_command_summary, active_since_ts, ttl_seconds = 600, image = 'python:3.11-slim', cpu, memory_mib, state }) {
    const fields = { active_call_id, active_command_summary, active_since_ts, ttl_seconds, image, cpu: cpu === undefined ? undefined : String(cpu), memory_mib, state };
    for (const key of Object.keys(fields)) {
      if (fields[key] === undefined) delete fields[key];
    }
    return this.#emitLine(
      this.#buildRecord(RECORD_KINDS.E_SANDBOX, fields, ts),
      `record.${RECORD_KINDS.E_SANDBOX}`,
    );
  }

  result({ ts, call_id, parent_message_id, agent_slug, sandbox_id, command, started_at, duration_ms, exit_code, status, stdout_bytes, stderr_bytes, stdout_truncated, stderr_truncated, stdout_tail_16k, stderr_tail_16k, attempt, bump_to_memory_mib }) {
    const fields = {
      call_id,
      parent_message_id,
      agent_slug,
      sandbox_id,
      command,
      started_at,
      duration_ms,
      status,
      stdout_bytes,
      stderr_bytes,
      stdout_truncated,
      stderr_truncated,
      stdout_tail_16k,
      stderr_tail_16k,
      attempt,
    };
    if (exit_code !== undefined) fields.exit_code = exit_code;
    fields.bump_to_memory_mib = bump_to_memory_mib ?? null;
    return this.#emitLine(
      this.#buildRecord(RECORD_KINDS.F_RESULT, fields, ts),
      `record.${RECORD_KINDS.F_RESULT}`,
    );
  }

  depRecovery({ ts, call_id, parent_message_id, max_attempts, attempt, duration_ms, chunk }) {
    const fields = { call_id, parent_message_id, max_attempts, attempt };
    if (duration_ms !== undefined) fields.duration_ms = duration_ms;
    const line = this.#buildRecord(RECORD_KINDS.G_DEP_RECOVERY, fields, ts);
    if (chunk && typeof chunk === 'object') {
      const sub = { ts: chunk.ts || line.ts, call_id: chunk.call_id ?? call_id, chunk: chunk.chunk };
      line['dep.install_output_chunk'] = sub;
    }
    return this.#emitLine(line, `record.${RECORD_KINDS.G_DEP_RECOVERY}`);
  }

  oom({ ts, call_id, parent_message_id, phase, evidence_path, bump_to_memory_mib }) {
    const fields = { call_id, parent_message_id, phase };
    if (evidence_path !== undefined) fields.evidence_path = evidence_path;
    if (bump_to_memory_mib === undefined) fields.bump_to_memory_mib = 1024;
    else fields.bump_to_memory_mib = bump_to_memory_mib;
    return this.#emitLine(
      this.#buildRecord(RECORD_KINDS.H_OOM, fields, ts),
      `record.${RECORD_KINDS.H_OOM}`,
    );
  }

  run({ ts, run_id, terminal_reason, exit_code, cli_deadline_ms, storage_mode, task_summary }) {
    const fields = { run_id, terminal_reason };
    if (exit_code !== undefined && exit_code !== null) fields.exit_code = exit_code;
    fields.cli_deadline_ms = cli_deadline_ms === undefined ? 180000 : cli_deadline_ms;
    if (storage_mode === undefined) fields.storage_mode = 'in_memory';
    else fields.storage_mode = storage_mode;
    if (task_summary !== undefined) fields.task_summary = task_summary;
    return this.#emitLine(
      this.#buildRecord(RECORD_KINDS.I_RUN, fields, ts),
      `record.${RECORD_KINDS.I_RUN}`,
    );
  }

  contractJ({ ts, run_id, file_path, schema_valid, validation_errors, payload_sha256, event_count }) {
    return this.#emitLine(
      this.#buildRecord(
        RECORD_KINDS.J_CONTRACT,
        { run_id, file_path, schema_valid, validation_errors, payload_sha256, event_count },
        ts,
      ),
      `record.${RECORD_KINDS.J_CONTRACT}`,
    );
  }

  transcriptK({ ts, run_id, transcript_path, format, event_count, size_bytes }) {
    return this.#emitLine(
      this.#buildRecord(
        RECORD_KINDS.K_TRANSCRIPT,
        { run_id, transcript_path, format, event_count, size_bytes },
        ts,
      ),
      `record.${RECORD_KINDS.K_TRANSCRIPT}`,
    );
  }

  user({ ts, run_id, text, source = 'prompt' }) {
    return this.#emitLine(
      this.#buildRecord(RECORD_KINDS.USER, { ts, run_id, text, source }, ts),
      `record.${RECORD_KINDS.USER}`,
    );
  }
}

export function nowIsoTimestamp() {
  return nowIso();
}

export { EventBus } from './bus.mjs';
export { Redactor } from './redaction.mjs';
export * from './records.mjs';