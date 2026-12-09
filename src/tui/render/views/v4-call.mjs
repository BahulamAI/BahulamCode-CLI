import { STATUS } from "../../lib/glyphs.mjs";
import { paint } from "../../lib/ansi.mjs";
import { duration, midTrunc, cap } from "../../lib/timefmt.mjs";
import { constrain, chromeLine } from "./layout.mjs";

function statusEntry(status) {
  switch (status) {
    case "pass":
      return STATUS.pass;
    case "fail":
      return STATUS.fail;
    case "not-run":
      return STATUS.wait;
    case "unsupported":
      return STATUS.unsupported;
    default:
      return STATUS.wait;
  }
}

export function renderV4(store, opts = {}) {
  const ansi = opts.ansi === true;
  const wide = (opts.cols ?? 120) >= 120;
  const rows = opts.rows ?? 32;
  const callId = opts.selectedCall;
  const call = store.calls.get(callId);
  const lines = [];
  lines.push(chromeLine({ ...opts, viewId: "4", viewTitle: " Call Detail " }));
  lines.push("");
  if (!call) {
    lines.push(" (no call selected)");
    return constrain(lines, { cols: opts.cols ?? 120, rows, keepTail: 0 });
  }
  const start = call.start;
  const result = call.result;

  lines.push(" Metadata");
  if (start) {
    lines.push(`  call        ${start.call_id}`);
    lines.push(`  parent-msg  ${start.parent_message_id ?? "-"}`);
    lines.push(`  agent       ${start.agent_slug ?? "-"}`);
    lines.push(`  sandbox     ${start.sandbox_id ?? "-"}`);
    lines.push(`  command     ${cap(start.command ?? "", wide ? 96 : 56)}`);
    lines.push(`  timeout     ${start.timeout_ms != null ? `${start.timeout_ms}ms` : "-"}`);
  } else if (result) {
    lines.push(`  call        ${result.call_id}`);
    lines.push(`  agent       ${result.agent_slug ?? "-"}`);
    lines.push(`  command     ${cap(result.command ?? "", wide ? 96 : 56)}`);
  }
  if (result) {
    const entry = statusEntry(result.status);
    lines.push(`  status      ${paint(entry.color, entry.glyph, ansi)} ${result.status} ${paint(entry.color, entry.badge, ansi)}`);
    lines.push(`  exit_code   ${result.exit_code ?? "-"}`);
    lines.push(`  duration    ${duration(result.duration_ms ?? 0)}`);
    lines.push(`  stdout      ${result.stdout_bytes ?? "-"} bytes ${result.stdout_truncated ? "[TRUNCATED]" : ""}`);
    lines.push(`  stderr      ${result.stderr_bytes ?? "-"} bytes ${result.stderr_truncated ? "[TRUNCATED]" : ""}`);
    const maxAttempt = call.deps?.reduce((m, d) => Math.max(m, d.max_attempts ?? 1), 1) ?? 1;
    lines.push(`  attempt     ${result.attempt ?? 1}/${maxAttempt}`);
    if (result.bump_to_memory_mib != null) {
      lines.push(`  bump        ${paint(STATUS.oom.color, STATUS.oom.glyph, ansi)} bump_to=${result.bump_to_memory_mib}Mi ${paint(STATUS.oom.color, "[BUMP USED]", ansi)}`);
    }
  }

  lines.push("");
  lines.push(" Recovery Timeline");
  const timeline = [];
  for (const oom of call.ooms ?? []) {
    timeline.push(`${paint(STATUS.oom.color, STATUS.oom.glyph, ansi)} OOM phase=${oom.phase} bump_to=${oom.bump_to_memory_mib}Mi ${oom.evidence_path ? `evidence=${oom.evidence_path}` : ""}`);
  }
  for (const dep of call.deps ?? []) {
    timeline.push(`${paint(STATUS.dep.color, STATUS.dep.glyph, ansi)} DEP phase=${dep.phase} ${dep.missing ? `missing=${dep.missing} ` : ""}attempt=${dep.attempt}/${dep.max_attempts ?? "?"} ${dep.outcome ?? ""}`);
  }
  const capTimeline = rows <= 24 ? 3 : 12;
  if (!timeline.length) lines.push("  (none)");
  for (const item of timeline.slice(-capTimeline)) lines.push(`  ${item}`);

  lines.push("");
  lines.push(wide ? " STDOUT / STDERR side-by-side" : " STDOUT / STDERR (tabbed, 80x24)");
  const stdoutLines = tailLines(result?.stdout_tail_16k ?? "", wide ? 6 : 4);
  const stderrLines = tailLines(result?.stderr_tail_16k ?? "", wide ? 6 : 4);
  const maxLines = Math.max(stdoutLines.length, stderrLines.length, 1);
  if (wide) {
    for (let i = 0; i < maxLines; i += 1) {
      const left = (stdoutLines[i] ?? "").slice(0, 52);
      const right = (stderrLines[i] ?? "").slice(0, 52);
      lines.push(`  ${left.padEnd(53)}${right}`);
    }
  } else {
    lines.push("  [o] stdout");
    for (const line of stdoutLines) lines.push(`  ${line.slice(0, 72)}`);
    lines.push("  [e] stderr");
    for (const line of stderrLines) lines.push(`  ${line.slice(0, 72)}`);
  }
  if (result?.stdout_truncated || result?.stderr_truncated) {
    lines.push(`  [TRUNCATED TO LAST 16 KiB]`);
  }
  return constrain(lines, { cols: opts.cols ?? 120, rows, keepTail: rows <= 24 ? 8 : 0 });
}

function tailLines(text, max) {
  if (!text) return [];
  const lines = String(text).split("\n");
  return lines.slice(-max);
}

export const v4CollapseRule = "80x24: outputs become tabbed full-width panes; recovery timeline capped at 3 rows";