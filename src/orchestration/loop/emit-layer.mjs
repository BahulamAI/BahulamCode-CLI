import { isoNow } from './lifecycle.mjs';

const H_BUMP_CONSTANT = 1024;

export function makeEmissionLayer({ coreRef = null, hub = null, transcript = null, logger = null } = {}) {
  const seqByCall = new Map();

  function nextSeq(callId) {
    const current = seqByCall.get(callId) ?? 0;
    seqByCall.set(callId, current + 1);
    return current;
  }

  function line(kind, fields, ts = null) {
    const record = { ts: ts ?? isoNow() };
    if (kind !== null && kind !== undefined) record.kind = kind;
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) record[key] = value;
    }
    return record;
  }

  function fallbackEmit(record) {
    try { transcript?.writeLine?.(record); } catch (error) {
      if (logger?.warn) logger.warn(`transcript write failed: ${error.message}`);
    }
    try { hub?.emit?.(record); } catch (error) {
      if (logger?.warn) logger.warn(`bus emit failed: ${error.message}`);
    }
    return record;
  }

  const layer = {
    mode: coreRef ? 'canonical' : 'fallback',
    canonical: Boolean(coreRef),
    core() {
      return typeof coreRef === 'function' ? coreRef() : coreRef ?? null;
    },

    user({ ts, run_id, text, source }) {
      const core = layer.core();
      if (core) return core.user({ ts, run_id, text, source });
      return fallbackEmit(line('USER', { run_id, text, source }, ts));
    },

    depRecovery({ ts, call_id, parent_message_id, max_attempts, attempt, duration_ms, depInstallChunk }) {
      const core = layer.core();
      if (core) return core.depRecovery({ ts, call_id, parent_message_id, max_attempts, attempt, duration_ms, chunk: depInstallChunk ?? undefined });
      const record = line('G_dep_recovery', { call_id, parent_message_id, max_attempts, attempt }, ts);
      if (duration_ms !== undefined) record.duration_ms = duration_ms;
      if (depInstallChunk) record['dep.install_output_chunk'] = depInstallChunk;
      return fallbackEmit(record);
    },

    oom({ ts, call_id, parent_message_id, phase, evidence_path }) {
      const core = layer.core();
      if (core) return core.oom({ ts, call_id, parent_message_id, phase, evidence_path, bump_to_memory_mib: H_BUMP_CONSTANT });
      const record = line('H_oom', { call_id, parent_message_id, phase, bump_to_memory_mib: H_BUMP_CONSTANT }, ts);
      if (evidence_path !== undefined) record.evidence_path = evidence_path;
      return fallbackEmit(record);
    },

    run({ ts, run_id, terminal_reason, exit_code, cli_deadline_ms, storage_mode, task_summary }) {
      const core = layer.core();
      if (core) return core.run({ ts, run_id, terminal_reason, exit_code, cli_deadline_ms, storage_mode, task_summary });
      const record = line('I_run', {
        run_id,
        terminal_reason,
        cli_deadline_ms: cli_deadline_ms === undefined ? 180000 : cli_deadline_ms,
        storage_mode: storage_mode === undefined ? 'in_memory' : storage_mode,
      }, ts);
      if (exit_code !== undefined && exit_code !== null) record.exit_code = exit_code;
      if (task_summary !== undefined) record.task_summary = task_summary;
      return fallbackEmit(record);
    },

    depChunk({ ts, call_id, chunk }) {
      const core = layer.core();
      if (core) return core.depInstallOutputChunk({ ts, call_id, chunk });
      return fallbackEmit(line(null, { call_id, chunk }, ts));
    },

    toolCallStarted({ ts, call_id, parent_message_id, agent_slug, sandbox_id, command, timeout_ms }) {
      const core = layer.core();
      if (core) return core.toolCallStarted({ ts, call_id, parent_message_id, agent_slug, sandbox_id, command, timeout_ms });
      return fallbackEmit(line(null, { call_id, parent_message_id, agent_slug, sandbox_id, command, timeout_ms }, ts));
    },

    outputChunk({ ts, channel, run_id, agent_id, tool_call_id, payload }) {
      const core = layer.core();
      const seq = nextSeq(tool_call_id);
      if (core) return core.toolCallOutputChunk({ ts, channel, run_id, agent_id, tool_call_id, seq, payload, flush: 'line' });
      return fallbackEmit(line('output_chunk', { channel, run_id, agent_id, tool_call_id, seq, payload, flush: 'line' }, ts));
    },

    result(fields) {
      const core = layer.core();
      const input = { ...fields, bump_to_memory_mib: fields.bump_to_memory_mib ?? null };
      if (core) return core.result(input);
      const record = line('F_result', {
        call_id: input.call_id,
        parent_message_id: input.parent_message_id,
        agent_slug: input.agent_slug,
        sandbox_id: input.sandbox_id,
        command: input.command,
        started_at: input.started_at,
        duration_ms: input.duration_ms,
        status: input.status,
        stdout_bytes: input.stdout_bytes,
        stderr_bytes: input.stderr_bytes,
        stdout_truncated: input.stdout_truncated,
        stderr_truncated: input.stderr_truncated,
        stdout_tail_16k: input.stdout_tail_16k,
        stderr_tail_16k: input.stderr_tail_16k,
        attempt: input.attempt,
      }, input.ts);
      if (input.exit_code !== undefined) record.exit_code = input.exit_code;
      record.bump_to_memory_mib = input.bump_to_memory_mib ?? null;
      return fallbackEmit(record);
    },

    transcriptK({ ts, transcript_path, format, event_count, size_bytes }) {
      const core = layer.core();
      if (core) return core.transcriptK({ ts, transcript_path, format, event_count, size_bytes });
      return fallbackEmit(line('K_transcript', { transcript_path, format, event_count, size_bytes }, ts));
    },

    contractJ(fields) {
      const core = layer.core();
      if (core) return core.contractJ({ ...fields });
      return fallbackEmit(line('J_contract', {
        file_path: fields.file_path,
        schema_valid: fields.schema_valid,
        validation_errors: fields.validation_errors,
        payload_sha256: fields.payload_sha256,
        event_count: fields.event_count,
      }, fields.ts));
    },
  };

  return layer;
}