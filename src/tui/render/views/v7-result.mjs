import { STATUS } from "../../lib/glyphs.mjs";
import { paint } from "../../lib/ansi.mjs";
import { midTrunc, cap } from "../../lib/timefmt.mjs";
import { formatUsageMeter } from "../../lib/usage.mjs";
import { constrain, chromeLine } from "./layout.mjs";
import { countsSummary } from "../../lib/store.mjs";

export function isTerminalRun(store) {
  return store.run != null;
}

export function retentionUntilQ(store, opts = {}) {
  if (!isTerminalRun(store)) return false;
  if (opts.keepOpenUntilQ === false) return false;
  return true;
}

export function renderV7(store, opts = {}) {
  const ansi = opts.ansi === true;
  const wide = (opts.cols ?? 120) >= 100;
  const rows = opts.rows ?? 32;
  const lines = [];
  const title = store.run?.terminal_reason === "success" ? " Result " : " Result (fail-fast) ";
  lines.push(chromeLine({ ...opts, viewId: "7", viewTitle: title }));
  lines.push("");
  const run = store.run;
  const summary = countsSummary(store);

  if (run?.terminal_reason === "success" || !run) {
    lines.push(" Task Output");
    lines.push(`  ${cap(run?.task_summary ?? "(no run record)", wide ? 96 : 56)}`);
    if (run?.session_answer) {
      lines.push(" Answer");
      lines.push(...wrapAnswer(String(run.session_answer), Math.max(10, (opts.cols ?? 120) - 4)));
    }
  } else {
    lines.push(" Failure Evidence");
    lines.push(`  reason       ${run?.terminal_reason ?? "-"}`);
    if (run?.session_answer) lines.push(...wrapAnswer(String(run.session_answer), Math.max(10, (opts.cols ?? 120) - 4)));
    const lastOom = lastOf(store, "H_oom");
    if (lastOom) {
      lines.push(`  oom          signal=${lastOom.signal ?? "-"} mem_before=${lastOom.mem_before ?? "-"}Mi bump_to=${lastOom.bump_to_memory_mib}Mi bump_used=${lastOom.bump_used ?? "-"} phase=${lastOom.phase}`);
      if (lastOom.evidence_path) lines.push(`  evidence     ${lastOom.evidence_path}`);
    }
    const failing = [...store.calls.values()].map((c) => c.result).filter((r) => r?.status === "fail").at(-1);
    if (failing) lines.push(`  failing call ${failing.call_id} ${cap(failing.command ?? "", 40)}`);
    const destroyed = [...store.sandboxes.values()].filter((s) => s.state === "destroyed").length;
    const total = store.sandboxes.size;
    if (total > 0) {
      const clean = destroyed === total;
      lines.push(`  sandboxes    ${destroyed}/${total} destroyed ${clean ? "cleanly" : "with stragglers"}`);
    }
  }

  const usageMeter = formatUsageMeter(run?.usage);
  if (usageMeter && !opts.shell) {
    lines.push("");
    lines.push(` Cost / Model  ${usageMeter}`);
  }

  lines.push("");
  lines.push(" Per-Agent Stats  (SENT/RCV/CALLS/DEP/OOM)");
  for (const [slug, stats] of Object.entries(summary.stats)) {
    const depMark = stats.installs > 0 ? ` DEP ${paint(STATUS.dep.color, "amber", ansi)}` : "";
    const oomMark = stats.ooms > 0 ? ` OOM ${paint(STATUS.oom.color, "magenta", ansi)}` : "";
    const failMark = run?.terminal_reason === "fail_fast_oom" ? ` ${paint(STATUS.fail.color, "red", ansi)}` : "";
    lines.push(`  ${midTrunc(slug, 12).padEnd(13)} SENT ${stats.sent} RCV ${stats.recv} CALLS ${stats.calls} DEP ${stats.installs} OOM ${stats.ooms}${depMark}${oomMark}${failMark}`);
  }
  lines.push(`  TOTAL ${Object.values(summary.stats).reduce((a, s) => a + s.sent, 0)} ${Object.values(summary.stats).reduce((a, s) => a + s.recv, 0)} ${Object.values(summary.stats).reduce((a, s) => a + s.calls, 0)} ${Object.values(summary.stats).reduce((a, s) => a + s.installs, 0)} ${Object.values(summary.stats).reduce((a, s) => a + s.ooms, 0)}`);

  lines.push("");
  lines.push(" A2A Flow Digest");
  const checked = [...store.messages.values()].filter((m) => m.response).length;
  lines.push(`  ${checked}/${store.messages.size} request/response pairs correlated`);
  for (const msg of [...store.messages.values()].slice(0, 5)) {
    const mark = msg.response ? ` ${paint(STATUS.pass.color, STATUS.pass.glyph, ansi)}` : ` ${paint(STATUS.wait.color, STATUS.wait.glyph, ansi)}`;
    lines.push(`  ${msg.response ? "DONE " : "WAIT "} ${midTrunc(msg.id, 8)} ${msg.request ? `${midTrunc(msg.request.from_agent ?? "", 8)} -> ${midTrunc(msg.request.to_agent ?? "", 8)}` : "?"}${mark}`);
  }

  lines.push("");
  lines.push(" Durable Artifacts");
  if (store.contract) {
    const c = store.contract;
    lines.push(`  contract    ${midTrunc(c.file_path ?? "-", 44)}`);
    lines.push(`              schema=${c.schema_valid ? paint(STATUS.pass.color, "complete \u2713", ansi) : paint(STATUS.fail.color, "invalid \u2717", ansi)} sha256=${c.payload_sha256 ?? "-"}`);
    lines.push(`              events=${c.event_count} errors=${Array.isArray(c.validation_errors) ? c.validation_errors.length : "?"}`);
  } else {
    lines.push(`  contract    (not emitted)`);
  }
  if (store.transcript) {
    const t = store.transcript;
    lines.push(`  transcript  ${midTrunc(t.transcript_path ?? "-", 44)} events=${t.event_count} ${t.size_bytes ?? "-"} bytes`);
    lines.push(`  replay      bahulam replay ${midTrunc(t.transcript_path ?? "-", 30)}`);
  } else {
    lines.push(`  transcript  (not recorded)`);
  }
  if (!opts.shell) {
    const retain = retentionUntilQ(store, opts)
      ? `view stays open until q (TUI-Q1=B)`
      : `auto-close`;
    lines.push(`  ${retain}`);
  }
  return constrain(lines, { cols: opts.cols ?? 120, rows, keepTail: rows <= 24 ? openKeepTail() : 0 });
}

/** Preserve every answer character while fitting the available pane width. */
function wrapAnswer(answer, width) {
  const lines = [];
  for (const source of answer.split('\n')) {
    if (!source) { lines.push('  '); continue; }
    let rest = source;
    while (rest.length > width) {
      let cut = rest.lastIndexOf(' ', width);
      if (cut < width / 2) cut = width;
      lines.push(`  ${rest.slice(0, cut)}`);
      rest = rest.slice(cut).replace(/^ /, '');
    }
    lines.push(`  ${rest}`);
  }
  return lines;
}

function openKeepTail() {
  return 10;
}

function lastOf(store, kind) {
  for (let i = store.timeline.length - 1; i >= 0; i -= 1) {
    if (store.timeline[i].kind === kind) return store.timeline[i];
  }
  return null;
}

export const v7CollapseRule = "80x24: right column becomes vertical tabs [o] output [s] stats [a] artifacts";
