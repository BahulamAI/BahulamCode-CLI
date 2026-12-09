import { clockInteractive, midTrunc, cap } from "../../lib/timefmt.mjs";
import { constrain, chromeLine } from "./layout.mjs";

const CATEGORY_TAGS = {
  A_init: "INIT",
  B_registry_row: "REG",
  C_agent_card: "CARD",
  D_a2a_message: "A2A",
  E_sandbox: "SBX",
  G_dep_recovery: "DEP",
  H_oom: "OOM",
  I_run: "END",
  J_contract: "END",
  K_transcript: "END",
  USER_message: "IN",
};

function tagFor(kind) {
  if (kind === "F_result" || kind === "tool-call.started" || kind === "tool-call.output_chunk") return "EXEC";
  if (kind === "dep.install_output_chunk") return "DEP";
  return CATEGORY_TAGS[kind] ?? "???";
}

export function renderV6(store, opts = {}) {
  const ansi = opts.ansi === true;
  const wide = (opts.cols ?? 120) >= 100;
  const rows = opts.rows ?? 32;
  const lines = [];
  lines.push(chromeLine({ ...opts, viewId: "6", viewTitle: " Event Log " }));
  lines.push("");
  lines.push(" Filter: INIT REG CARD A2A SBX EXEC DEP OOM END | / search | t type-mode | Space inspector");
  lines.push("");
  lines.push(" Events (5,000 circular buffer)");
  const search = opts.search ?? "";
  for (const event of store.timeline.slice(-60)) {
    const tag = tagFor(event.kind);
    if (search && !JSON.stringify(event).includes(search)) continue;
    const time = clockInteractive(event.ts, { ms: wide });
    const summary = eventSummary(event);
    lines.push(`  ${time} ${tag.padEnd(4)} ${cap(summary, wide ? 88 : 60)}`);
  }
  lines.push("");
  lines.push(" Inspector (logfmt)");
  const selected = opts.selectedEventUid ? store.timeline.find((e) => e.uid === opts.selectedEventUid) : store.timeline[store.timeline.length - 1];
  if (selected) {
    for (const [k, v] of Object.entries(selected).slice(0, rows <= 24 ? 2 : 4)) {
      lines.push(`  ${k}=${cap(String(v), 60)}`);
    }
  } else {
    lines.push("  (no events)");
  }
  return constrain(lines, { cols: opts.cols ?? 120, rows, keepTail: 2 });
}

function eventSummary(event) {
  switch (event.kind) {
    case "F_result":
      return `call ${midTrunc(event.call_id, 8)} status=${event.status} ${midTrunc(event.command ?? "", 20)}`;
    case "tool-call.started":
      return `call ${midTrunc(event.call_id, 8)} started ${midTrunc(event.command ?? "", 20)}`;
    case "tool-call.output_chunk":
      return `chunk ${midTrunc(event.call_id, 8)} ${event.stream} ${cap(event.chunk ?? "", 24)}`;
    case "dep.install_output_chunk":
      return `install ${midTrunc(event.call_id, 8)} ${cap(event.chunk ?? "", 24)}`;
    case "D_a2a_message":
      return event.response_to_message_id
        ? `resp ${midTrunc(event.response_to_message_id, 8)} ${event.status ?? ""}`
        : `msg ${midTrunc(event.message_id, 8)} ${event.from_agent ?? ""}->${event.to_agent ?? ""}`;
    case "B_registry_row":
      return `agent ${event.agent_slug ?? ""} ${event.registry_kind ?? ""}`;
    case "E_sandbox":
      return `sandbox ${midTrunc(event.sandbox_id, 8)} ${event.state}`;
    case "G_dep_recovery":
      return `dep ${midTrunc(event.call_id, 8)} ${event.missing ?? ""} ${event.attempt ?? ""}`;
    case "H_oom":
      return `oom ${midTrunc(event.call_id, 8)} ${event.phase} bump_to=${event.bump_to_memory_mib}`;
    case "A_init":
      return `init step=${event.step} ${event.name} ${event.status}`;
    case "I_run":
      return `run ${midTrunc(event.run_id, 8)} ${event.terminal_reason}`;
    case "J_contract":
      return `contract ${midTrunc(event.file_path, 24)} valid=${event.schema_valid}`;
    case "K_transcript":
      return `transcript ${midTrunc(event.transcript_path, 24)} events=${event.event_count}`;
    case "USER_message":
      return `user ${event.source} ${cap(event.text ?? "", 24)}`;
    default:
      return String(event.kind);
  }
}

export const v6CollapseRule = "80x24: drop sandbox column; drop ms fraction; inspector capped at 2 rows; 1-letter category strip";