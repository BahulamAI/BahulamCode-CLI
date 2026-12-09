import { KIND } from "../lib/events.mjs";
import { isoUtc, cap, quoteLogfmt } from "../lib/timefmt.mjs";

const STAGE = {
  [KIND.USER]: "S0",
  [KIND.INIT]: "S1",
  [KIND.REG]: "S2",
  [KIND.CARD]: "S2",
  [KIND.SBX]: "S3",
  [KIND.A2A]: "S4",
  [KIND.CALL_START]: "S5",
  [KIND.RESULT]: "S5",
  [KIND.DEP]: "S6",
  [KIND.DEP_CHUNK]: "S6",
  [KIND.OOM]: "S7",
  [KIND.RUN]: "S8",
  [KIND.CONTRACT]: "S8",
  [KIND.TRANSCRIPT]: "S8",
};

function logo(event, opts = {}) {
  const ts = opts.ts ?? isoUtc(event.ts);
  const stage = STAGE[event.kind] ?? "S?";
  return `${ts} [${stage}]`;
}

function kv([key, value]) {
  if (value === undefined || value === null || value === "") return null;
  return `${key}=${String(value)}`;
}

function join(pairs) {
  return pairs.filter(Boolean).join(" ");
}

function tailLines(text, { verbose = false, max = 10 } = {}) {
  if (text == null || text === "") return [];
  const lines = String(text).split("\n");
  const chosen = verbose ? lines : lines.slice(-max);
  return chosen;
}

export function renderLogfmtLines(event, opts = {}) {
  if (!event || !event.kind) return [];
  switch (event.kind) {
    case KIND.USER: {
      const head = logo(event, opts);
      const pairs = join([
        kv(["source", event.source]),
        kv(["text", quoteLogfmt(cap(event.text, 120))]),
      ]);
      return [`${head} USER ${pairs}`];
    }
    case KIND.INIT: {
      const head = logo(event, opts);
      const stepTotal = event.total_steps ?? opts.initTotal ?? 6;
      const stepLabel = `${event.step}/${stepTotal}`;
      const pairs = join([
        kv(["step", stepLabel]),
        kv(["name", event.name]),
        kv(["status", event.status]),
        kv(["duration", event.duration_ms != null ? `${event.duration_ms}ms` : null]),
        kv(["path", event.path]),
        kv(["detail", quoteLogfmt(cap(event.detail, 120))]),
        kv(["probe_url", event.probe_url]),
        kv(["probe_http_status", event.probe_http_status]),
        kv(["peer_token_issued", event.peer_token_issued]),
        kv(["agents_started_count", event.agents_started_count]),
        kv(["agents_total_count", event.agents_total_count]),
      ]);
      return [`${head} INIT ${pairs}`];
    }
    case KIND.REG: {
      const head = logo(event, opts);
      const status = event.status ?? (event.health_last_verified ? "ready" : "starting");
      const pairs = join([
        kv(["id", event.id]),
        kv(["agent", event.agent_slug]),
        kv(["kind", event.registry_kind]),
        kv(["port", event.port]),
        kv(["status", status]),
        kv(["transport", event.transport]),
        kv(["root", event.root_kind]),
        kv(["access", event.access]),
        kv(["sandbox", event.sandbox_id ?? "none"]),
        kv(["card", event.agent_card_url]),
        kv(["host_pid", event.host_pid]),
        kv(["started_at", event.started_at]),
      ]);
      return [`${head} REG ${pairs}`];
    }
    case KIND.CARD: {
      const head = logo(event, opts);
      const skills = Array.isArray(event.skills) ? event.skills.map((s) => (typeof s === "string" ? s : s?.id ?? s?.name)).filter(Boolean).join(",") : event.skills;
      const caps = event.capabilities
        ? Object.entries(event.capabilities).map(([k, v]) => `${k}:${v}`).join(",")
        : null;
      const pairs = join([
        kv(["agent", event.agent_slug ?? event.name]),
        kv(["name", quoteLogfmt(cap(event.name ?? event.agent_slug, 120))]),
        kv(["skills", skills]),
        kv(["caps", caps]),
        kv(["url", event.agent_card_url]),
      ]);
      return [`${head} CARD ${pairs}`];
    }
    case KIND.SBX: {
      const head = logo(event, opts);
      const pairs = join([
        kv(["sandbox", event.sandbox_id]),
        kv(["agent", event.agent_slug ?? "none"]),
        kv(["state", event.state]),
        kv(["image", event.image]),
        kv(["cpu", event.cpu]),
        kv(["mem", event.memory_mib != null ? `${event.memory_mib}Mi` : null]),
        kv(["bumped_mem", event.bumped_memory_mib != null ? `${event.bumped_memory_mib}Mi` : null]),
      ]);
      return [`${head} SBX ${pairs}`];
    }
    case KIND.CALL_START: {
      const head = logo(event, opts);
      const pairs = join([
        kv(["call", event.call_id]),
        kv(["parent", event.parent_message_id]),
        kv(["agent", event.agent_slug]),
        kv(["sandbox", event.sandbox_id]),
        kv(["phase", "start"]),
        kv(["cmd", quoteLogfmt(cap(event.command, 120))]),
        kv(["timeout", event.timeout_ms != null ? `${event.timeout_ms}ms` : null]),
      ]);
      return [`${head} EXEC ${pairs}`];
    }
    case KIND.RESULT: {
      const head = logo(event, opts);
      const lines = [];
      const pairs = join([
        kv(["call", event.call_id]),
        kv(["parent", event.parent_message_id]),
        kv(["agent", event.agent_slug]),
        kv(["sandbox", event.sandbox_id]),
        kv(["phase", "done"]),
        kv(["status", event.status]),
        kv(["exit", event.exit_code]),
        kv(["duration", event.duration_ms != null ? `${event.duration_ms}ms` : null]),
        kv(["attempt", event.attempt]),
        kv(["bump_to", event.bump_to_memory_mib != null ? `${event.bump_to_memory_mib}Mi` : null]),
        kv(["stdout_bytes", event.stdout_bytes]),
        kv(["stderr_bytes", event.stderr_bytes]),
      ]);
      lines.push(`${head} EXEC ${pairs}`);
      const showTail = event.status === "fail" || opts.verbose;
      if (showTail) {
        for (const line of tailLines(event.stderr_tail_16k, { verbose: opts.verbose })) {
          lines.push(`  stderr | ${line}`);
        }
      }
      return lines;
    }
    case KIND.DEP: {
      const head = logo(event, opts);
      const attemptMax = event.max_attempts != null ? `${event.attempt}/${event.max_attempts}` : `${event.attempt}`;
      const pairs = join([
        kv(["call", event.call_id]),
        kv(["parent", event.parent_message_id]),
        kv(["phase", event.phase]),
        kv(["missing", event.missing]),
        kv(["attempt", attemptMax]),
        kv(["max", event.max_attempts]),
        kv(["cmd", event.cmd ? quoteLogfmt(cap(event.cmd, 120)) : null]),
        kv(["outcome", event.outcome]),
        kv(["duration", event.duration_ms != null ? `${event.duration_ms}ms` : null]),
      ]);
      return [`${head} DEP ${pairs}`];
    }
    case KIND.DEP_CHUNK: {
      const head = logo(event, opts);
      const pairs = join([
        kv(["call", event.call_id]),
        kv(["line", quoteLogfmt(cap(event.chunk, 120))]),
      ]);
      return [`${head} INSTALL ${pairs}`];
    }
    case KIND.OOM: {
      const head = logo(event, opts);
      const pairs = join([
        kv(["call", event.call_id]),
        kv(["parent", event.parent_message_id]),
        kv(["signal", event.signal]),
        kv(["mem_before", event.mem_before != null ? `${event.mem_before}Mi` : null]),
        kv(["bump_to", event.bump_to_memory_mib != null ? `${event.bump_to_memory_mib}Mi` : null]),
        kv(["bump_used", event.bump_used]),
        kv(["phase", event.phase]),
        kv(["retry_outcome", event.retry_outcome]),
        kv(["fail_fast", event.fail_fast]),
        kv(["evidence", event.evidence_path]),
      ]);
      return [`${head} OOM ${pairs}`];
    }
    case KIND.RUN: {
      const head = logo(event, opts);
      const counts = opts.counts ?? {};
      const lines = [];
      const pairs = join([
        kv(["id", event.run_id]),
        kv(["status", event.terminal_reason === "success" ? "success" : "failed"]),
        kv(["reason", event.terminal_reason]),
        kv(["exit", event.exit_code]),
        kv(["duration", event.duration_ms != null ? `${event.duration_ms}ms` : null]),
        kv(["msgs", counts.msgs]),
        kv(["calls", counts.calls]),
        kv(["installs", counts.installs]),
        kv(["ooms", counts.ooms]),
        kv(["storage", event.storage_mode ?? "in_memory"]),
        kv(["deadline", event.cli_deadline_ms]),
        kv(["summary", quoteLogfmt(cap(event.task_summary, 120))]),
      ]);
      lines.push(`${head} RUN ${pairs}`);
      lines.push("--- TASK OUTPUT ---");
      lines.push(String(event.task_summary ?? ""));
      lines.push("--- END TASK OUTPUT ---");
      return lines;
    }
    case KIND.CONTRACT: {
      const head = logo(event, opts);
      const pairs = join([
        kv(["path", event.file_path]),
        kv(["schema", "v1.0"]),
        kv(["valid", event.schema_valid]),
        kv(["sha256", event.payload_sha256]),
        kv(["events", event.event_count]),
        kv(["errors", Array.isArray(event.validation_errors) ? event.validation_errors.length : null]),
      ]);
      return [`${head} CONTRACT ${pairs}`];
    }
    case KIND.TRANSCRIPT: {
      const head = logo(event, opts);
      const pairs = join([
        kv(["path", event.transcript_path]),
        kv(["events", event.event_count]),
        kv(["bytes", event.size_bytes]),
      ]);
      return [`${head} TRANSCRIPT ${pairs}`];
    }
    case KIND.CALL_CHUNK:
      return [];
    case KIND.A2A: {
      const head = logo(event, opts);
      if (event.response_to_message_id) {
        const pairs = join([
          kv(["msg", event.response_to_message_id]),
          kv(["status", event.status ?? "completed"]),
          kv(["duration", event.duration_ms != null ? `${event.duration_ms}ms` : null]),
          kv(["summary", event.summary ? quoteLogfmt(cap(event.summary, 120)) : null]),
        ]);
        return [`${head} A2A ${pairs}`];
      }
      const pairs = join([
        kv(["msg", event.message_id]),
        kv(["from", event.from_agent]),
        kv(["to", event.to_agent]),
        kv(["type", event.type]),
        kv(["op", event.op]),
        kv(["status", event.status ?? "sent"]),
      ]);
      return [`${head} A2A ${pairs}`];
    }
    default:
      return [];
  }
}

export function renderTeardownLine(store, opts = {}) {
  const ts = opts.ts ?? isoUtc(new Date().toISOString());
  const total = store.sandboxes.size;
  if (total === 0) return null;
  const destroyed = [...store.sandboxes.values()].filter((s) => s.state === "destroyed").length;
  const clean = destroyed === total ? "clean" : "missing";
  return `${ts} [S9] TEARDOWN sandboxes=${destroyed}/${total} destroyed=${clean}`;
}