const TS0 = Date.parse("2026-12-09T10:00:00.000Z");

export const RID = "run-7c1e";

function ts(ms) {
  return new Date(TS0 + ms).toISOString();
}

export function fixtureTs(ms) {
  return ts(ms);
}

export function userEvent() {
  return {
    kind: "USER_message",
    ts: ts(0),
    run_id: RID,
    text: "Run data-checks for repo-alpha",
    source: "prompt",
  };
}

export function initEvents() {
  const steps = [
    { step: 1, name: "probe", status: "done", duration_ms: 4120, detail: "gateway reachable" },
    { step: 2, name: "peer-token", status: "done", duration_ms: 300, detail: "token issued" },
    { step: 3, name: "agents", status: "done", duration_ms: 990, detail: "3/3 agents started" },
    { step: 4, name: "registry", status: "done", duration_ms: 720, detail: "2 rows", path: "~/.bahulam/factory/agent-registry.json" },
    { step: 5, name: "sandboxes", status: "done", duration_ms: 1330, detail: "1 sandbox" },
    { step: 6, name: "health", status: "done", duration_ms: 540, detail: "healthy", probe_url: "http://127.0.0.1:8777", probe_http_status: 200, peer_token_issued: true, agents_started_count: 3, agents_total_count: 3 },
  ];
  return steps.map((s, i) => ({ kind: "A_init", ts: ts(100 + i * 10), run_id: RID, ...s }));
}

export function registryOrchestrator() {
  return {
    record: "B_registry_row",
    ts: ts(200),
    id: "agt-orb",
    kind: "orchestrator",
    agent_slug: "orchestrator",
    agent_card_url: "http://127.0.0.1:8777/.well-known/agent-card.json",
    runtime: "host-process",
    transport: "A2A JSON-RPC",
    root_kind: "standalone",
    access: "rw",
    sandbox_id: null,
    host_pid: 8123,
    started_at: ts(150),
    health_last_verified: ts(1400),
  };
}

export function registryWorker() {
  return {
    record: "B_registry_row",
    ts: ts(210),
    id: "agt-wpy",
    kind: "repository",
    agent_slug: "worker-py",
    agent_card_url: "http://127.0.0.1:24812/.well-known/agent-card.json",
    runtime: "host-process",
    transport: "A2A JSON-RPC",
    root_kind: "repository",
    access: "rw",
    sandbox_id: "snd-9f2a04",
    project_root: "/work/repo-alpha",
    project_hash: "a1b2c3d4",
    host_pid: 8124,
    started_at: ts(151),
    health_last_verified: ts(1401),
  };
}

export function cardOrchestrator() {
  return {
    kind: "C_agent_card",
    ts: ts(220),
    agent_slug: "orchestrator",
    skills: [{ id: "orch", name: "Orchestration" }],
    capabilities: { streaming: true, pushNotifications: false },
    agent_card_url: "http://127.0.0.1:8777/.well-known/agent-card.json",
  };
}

export function cardWorker() {
  return {
    kind: "C_agent_card",
    ts: ts(221),
    agent_slug: "worker-py",
    skills: [{ id: "py", name: "python", tags: ["sandbox"] }, { id: "pytest", name: "pytest" }],
    capabilities: { streaming: true, pushNotifications: false },
    agent_card_url: "http://127.0.0.1:24812/.well-known/agent-card.json",
  };
}

export function sandboxReady() {
  return {
    kind: "E_sandbox",
    ts: ts(230),
    sandbox_id: "snd-9f2a04",
    agent_slug: "worker-py",
    state: "ready",
    ttl_seconds: 600,
    image: "python:3.12-slim",
    cpu: 2,
    memory_mib: 512,
  };
}

export function sandboxInUse() {
  return {
    kind: "E_sandbox",
    ts: ts(400),
    sandbox_id: "snd-9f2a04",
    agent_slug: "worker-py",
    state: "in-use",
    ttl_seconds: 600,
    image: "python:3.12-slim",
    cpu: 2,
    memory_mib: 512,
    active_call_id: "call-01",
    active_command_summary: "python run_checks.py",
    active_since_ts: ts(399),
  };
}

export function sandboxDestroyed() {
  return {
    kind: "E_sandbox",
    ts: ts(9500),
    sandbox_id: "snd-9f2a04",
    agent_slug: "worker-py",
    state: "destroyed",
    ttl_seconds: 0,
    image: "python:3.12-slim",
    cpu: 2,
    memory_mib: 512,
  };
}

export function msgRequest(msgId, toAgent, tsMs, op = "sandbox-exec") {
  return {
    kind: "D_a2a_message",
    ts: ts(tsMs),
    message_id: msgId,
    from_agent: "orchestrator",
    to_agent: toAgent,
    type: "RemoteTrigger",
    op,
    status: "sent",
  };
}

export function msgResponse(responseTo, status, durationMs, summary, tsMs) {
  return {
    kind: "D_a2a_message",
    ts: ts(tsMs),
    response_to_message_id: responseTo,
    message_id: `resp-${responseTo}`,
    status,
    duration_ms: durationMs,
    summary,
  };
}

export function callStart(callId, parentMsg, command, tsMs, agentSlug = "worker-py", sandboxId = "snd-9f2a04") {
  return {
    kind: "tool-call.started",
    ts: ts(tsMs),
    call_id: callId,
    parent_message_id: parentMsg,
    agent_slug: agentSlug,
    sandbox_id: sandboxId,
    command,
    timeout_ms: 60000,
  };
}

export function chunk(callId, stream, text, tsMs) {
  return {
    kind: "tool-call.output_chunk",
    ts: ts(tsMs),
    call_id: callId,
    stream,
    chunk: text,
  };
}

export function resultPass(callId, parentMsg, tsMs, extra = {}) {
  return {
    kind: "F_result",
    ts: ts(tsMs),
    call_id: callId,
    parent_message_id: parentMsg,
    agent_slug: "worker-py",
    sandbox_id: "snd-9f2a04",
    command: "python run_checks.py",
    started_at: ts(tsMs - 1800),
    duration_ms: 1800,
    exit_code: 0,
    status: "pass",
    stdout_bytes: 1234,
    stderr_bytes: 64,
    stdout_truncated: false,
    stderr_truncated: false,
    stdout_tail_16k: "check 1 ok\ncheck 2 ok\ncheck 3 ok",
    stderr_tail_16k: "",
    attempt: 1,
    bump_to_memory_mib: null,
    ...extra,
  };
}

export function resultFail() {
  return {
    kind: "F_result",
    ts: ts(3100),
    call_id: "call-02",
    parent_message_id: "msg-0015",
    agent_slug: "worker-py",
    sandbox_id: "snd-9f2a04",
    command: "python heavy_job.py",
    started_at: ts(2100),
    duration_ms: 950,
    exit_code: 137,
    status: "fail",
    stdout_bytes: 100,
    stderr_bytes: 5000,
    stdout_truncated: false,
    stderr_truncated: true,
    stdout_tail_16k: "",
    stderr_tail_16k: "MemoryError: CUDA OOM\nKilled\nmore evidence lines",
    attempt: 1,
    bump_to_memory_mib: null,
  };
}

export function oomDetected() {
  return {
    kind: "H_oom",
    ts: ts(3150),
    call_id: "call-02",
    parent_message_id: "msg-0015",
    phase: "detected",
    signal: "exit-137",
    mem_before: 512,
    bump_to_memory_mib: 1024,
    bump_used: false,
    evidence_path: "~/.bahulam/runs/run-7c1e/evidence/oom-call-02.log",
  };
}

export function oomBumping() {
  return {
    kind: "H_oom",
    ts: ts(3200),
    call_id: "call-02",
    parent_message_id: "msg-0015",
    phase: "bumping",
    bump_to_memory_mib: 1024,
    bump_used: true,
  };
}

export function depRetry() {
  return {
    kind: "G_dep_recovery",
    ts: ts(3400),
    call_id: "call-02",
    parent_message_id: "msg-0015",
    max_attempts: 3,
    attempt: 2,
    duration_ms: 1200,
    phase: "retry",
    missing: "pandas",
    cmd: "pip install pandas",
    agent_slug: "worker-py",
  };
}

export function resultRecovered() {
  return {
    kind: "F_result",
    ts: ts(5500),
    call_id: "call-02",
    parent_message_id: "msg-0015",
    agent_slug: "worker-py",
    sandbox_id: "snd-9f2a04",
    command: "python heavy_job.py",
    started_at: ts(4300),
    duration_ms: 1100,
    exit_code: 0,
    status: "pass",
    stdout_bytes: 2000,
    stderr_bytes: 0,
    stdout_truncated: false,
    stderr_truncated: false,
    stdout_tail_16k: "job done",
    stderr_tail_16k: "",
    attempt: 2,
    bump_to_memory_mib: 1024,
  };
}

export function resultUnsupported() {
  return {
    kind: "F_result",
    ts: ts(6000),
    call_id: "call-03",
    parent_message_id: "msg-0016",
    agent_slug: "worker-py",
    sandbox_id: null,
    command: "unsupported tool op",
    started_at: ts(5999),
    duration_ms: 1,
    exit_code: null,
    status: "unsupported",
    stdout_bytes: 0,
    stderr_bytes: 0,
    stdout_truncated: false,
    stderr_truncated: false,
    stdout_tail_16k: "",
    stderr_tail_16k: "",
    attempt: 1,
    bump_to_memory_mib: null,
  };
}

export function runSuccess() {
  return {
    kind: "I_run",
    ts: ts(9000),
    run_id: RID,
    terminal_reason: "success",
    exit_code: 0,
    cli_deadline_ms: 180000,
    storage_mode: "in_memory",
    task_summary: "Data checks completed for repo-alpha",
  };
}

export function contractEvent(eventCount = 38, indexes = []) {
  return {
    kind: "J_contract",
    ts: ts(9100),
    file_path: `.bahulam/runs/${RID}/emission-contract.json`,
    schema_valid: true,
    validation_errors: indexes,
    payload_sha256: "8f3c91a4d02b19c8aa66f3e5a71bc0de77af4e10c5ea8811d95d0d51b3a6c2f1",
    event_count: eventCount,
  };
}

export function transcriptEvent() {
  return {
    kind: "K_transcript",
    ts: ts(9200),
    transcript_path: `.bahulam/runs/${RID}/transcript.jsonl`,
    format: "jsonl",
    event_count: 38,
    size_bytes: 18841,
  };
}

export function fullScenario() {
  return [
    userEvent(),
    ...initEvents(),
    registryOrchestrator(),
    registryWorker(),
    cardOrchestrator(),
    cardWorker(),
    sandboxReady(),
    msgRequest("msg-0014", "worker-py", 300),
    callStart("call-01", "msg-0014", "python run_checks.py", 350),
    sandboxInUse(),
    chunk("call-01", "stdout", "check 1 ok", 360),
    chunk("call-01", "stdout", "check 2 ok", 390),
    chunk("call-01", "stderr", "warn skip fonts", 410),
    resultPass("call-01", "msg-0014", 2500),
    msgResponse("msg-0014", "completed", 2400, "checks passed", 2600),
    msgRequest("msg-0015", "worker-py", 2000),
    callStart("call-02", "msg-0015", "python heavy_job.py", 2050),
    resultFail(),
    oomDetected(),
    oomBumping(),
    depRetry(),
    resultRecovered(),
    msgResponse("msg-0015", "completed", 3500, "recovered after bump", 5600),
    msgRequest("msg-0016", "worker-py", 5900),
    resultUnsupported(),
    runSuccess(),
    contractEvent(),
    transcriptEvent(),
    sandboxDestroyed(),
  ];
}