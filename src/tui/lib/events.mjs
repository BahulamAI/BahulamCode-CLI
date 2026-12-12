export const KIND = {
  INIT: "A_init",
  REG: "B_registry_row",
  CARD: "C_agent_card",
  A2A: "D_a2a_message",
  SBX: "E_sandbox",
  RESULT: "F_result",
  DEP: "G_dep_recovery",
  OOM: "H_oom",
  RUN: "I_run",
  CONTRACT: "J_contract",
  TRANSCRIPT: "K_transcript",
  USER: "USER",
  CALL_START: "tool-call.started",
  CALL_CHUNK: "tool-call.output_chunk",
  DEP_CHUNK: "dep.install_output_chunk",
  DISCOVERY_REPO: "W_repo_discovered",
  DISCOVERY_AGENT: "W_agent_registered",
  DISCOVERY_START: "W_agent_started",
  DISCOVERY_READY: "W_sandbox_ready",
  DISCOVERY_DONE: "W_discovery_complete",
};

const KIND_ALIASES = {
  USER_message: KIND.USER,
};

const CANONICAL = new Set([...Object.values(KIND), ...Object.keys(KIND_ALIASES)]);

const BUS_EVENT_TOPICS = [KIND.CALL_START, KIND.CALL_CHUNK, KIND.DEP_CHUNK, "event"];

const STRUCTURAL = [
  { kind: KIND.CALL_START, test: (e) => typeof e.command === "string" && typeof e.timeout_ms === "number" && typeof e.call_id === "string" && e.stream === undefined },
  { kind: KIND.CALL_CHUNK, test: (e) => typeof e.chunk === "string" && typeof e.stream === "string" && typeof e.call_id === "string" && (e.stream === "stdout" || e.stream === "stderr") },
  { kind: KIND.DEP_CHUNK, test: (e) => typeof e.chunk === "string" && typeof e.call_id === "string" && e.install === true },
  { kind: KIND.RESULT, test: (e) => typeof e.duration_ms === "number" && typeof e.status === "string" && typeof e.command === "string" && typeof e.started_at !== "undefined" && typeof e.sandbox_id !== "undefined" },
  { kind: KIND.RUN, test: (e) => typeof e.terminal_reason === "string" && typeof e.run_id === "string" && typeof e.task_summary === "string" },
  { kind: KIND.A2A, test: (e) => typeof e.from_agent === "string" && (typeof e.message_id === "string" || typeof e.response_to_message_id === "string") },
];

const STRUCTURAL_TAIL = [
  { kind: KIND.REG, test: (e) => typeof e.agent_slug === "string" && typeof e.id === "string" && typeof e.agent_card_url === "string" },
  { kind: KIND.CARD, test: (e) => Array.isArray(e.skills) && (typeof e.name === "string" || typeof e.agent_slug === "string") },
  { kind: KIND.SBX, test: (e) => typeof e.sandbox_id === "string" && typeof e.state === "string" && typeof e.ttl_seconds === "number" },
  { kind: KIND.DEP, test: (e) => typeof e.missing === "string" && typeof e.max_attempts === "number" && typeof e.attempt === "number" },
  { kind: KIND.OOM, test: (e) => typeof e.phase === "string" && typeof e.bump_to_memory_mib === "number" },
  { kind: KIND.CONTRACT, test: (e) => typeof e.schema_valid === "boolean" && typeof e.payload_sha256 === "string" && typeof e.event_count === "number" },
  { kind: KIND.TRANSCRIPT, test: (e) => typeof e.transcript_path === "string" && e.format === "jsonl" && typeof e.size_bytes === "number" },
  { kind: KIND.USER, test: (e) => typeof e.text === "string" && typeof e.source === "string" && !e.command },
  { kind: KIND.INIT, test: (e) => typeof e.step === "number" && typeof e.name === "string" && typeof e.status === "string" && typeof e.duration_ms === "number" },
];

export function normalizeEvent(raw) {
  if (raw == null) return null;
  if (typeof raw === "string") {
    try {
      return normalizeEvent(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  const rawEvent = typeof raw.event === "object" && raw.event !== null ? raw.event : null;
  const rawRecord = typeof raw.record === "object" && raw.record !== null ? raw.record : null;
  const base = { ...rawEvent, ...rawRecord, ...raw };
  const record = typeof base.record === "string" ? base.record : (typeof base.type === "string" ? base.type : null);
  const kindDecl = base.kind;
  let kind = null;
  if (typeof record === "string" && CANONICAL.has(record)) kind = record;
  else if (typeof kindDecl === "string" && CANONICAL.has(kindDecl)) kind = kindDecl;
  else {
    for (const candidate of [...STRUCTURAL, ...STRUCTURAL_TAIL]) {
      try {
        if (candidate.test(base)) {
          kind = candidate.kind;
          break;
        }
      } catch {
        continue;
      }
    }
  }
  if (!kind && typeof kindDecl === "string" && kindDecl) kind = kindDecl;
  if (!kind) return null;
  if (KIND_ALIASES[kind]) kind = KIND_ALIASES[kind];
  const normalized = { ...base, kind, kindField: kindDecl };
  if (kind === KIND.REG && typeof base.registry_kind !== "string" && typeof kindDecl === "string" && !CANONICAL.has(kindDecl)) {
    normalized.registry_kind = kindDecl;
  }
  return normalized;
}

export function attachBus(bus, onEvent) {
  if (bus == null || typeof bus !== "object" || typeof onEvent !== "function") {
    return { ok: false, reason: "bus-unavailable" };
  }
  if (typeof bus.subscribe === "function") {
    const unsub = bus.subscribe((event) => onEvent(normalizeEvent(event)));
    return { ok: true, reason: null, unsubscribe: () => typeof unsub === "function" && unsub() };
  }
  if (typeof bus.on === "function") {
    const push = (payload) => onEvent(normalizeEvent(payload));
    bus.on("record", push);
    for (const topic of BUS_EVENT_TOPICS) {
      if (topic === "event") {
        bus.on("event", push);
      } else {
        bus.on(topic, push);
      }
    }
    return {
      ok: true,
      reason: null,
      unsubscribe: () => {
        if (typeof bus.off === "function") {
          bus.off("record", push);
          for (const topic of BUS_EVENT_TOPICS) {
            if (topic === "event") {
              bus.off("event", push);
            } else {
              bus.off(topic, push);
            }
          }
        }
      },
    };
  }
  if (typeof bus.onEvent === "function") {
    const unsub = bus.onEvent((event) => onEvent(normalizeEvent(event)));
    return { ok: true, reason: null, unsubscribe: () => typeof unsub === "function" && unsub() };
  }
  return { ok: false, reason: "bus-shape-unrecognized" };
}

export async function* jsonlSource(iterable) {
  for await (const line of iterable) {
    const text = typeof line === "string" ? line : String(line ?? "");
    const trimmed = text.trim();
    if (!trimmed) continue;
    const normalized = normalizeEvent(trimmed);
    if (normalized) yield normalized;
  }
}

export function* jsonlSourceSync(lines) {
  for (const line of lines) {
    const text = typeof line === "string" ? line : String(line ?? "");
    const trimmed = text.trim();
    if (!trimmed) continue;
    const normalized = normalizeEvent(trimmed);
    if (normalized) yield normalized;
  }
}