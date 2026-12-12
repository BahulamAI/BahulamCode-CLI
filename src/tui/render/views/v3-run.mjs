import { STATUS, TREE_TOKENS } from "../../lib/glyphs.mjs";
import { paint } from "../../lib/ansi.mjs";
import { duration, midTrunc, cap } from "../../lib/timefmt.mjs";
import { constrain, chromeLine } from "./layout.mjs";
import { countsSummary } from '../../lib/store.mjs';

function resultStatus(result) {
  switch (result?.status) {
    case "pass":
      return STATUS.pass;
    case "fail":
      return STATUS.fail;
    case "not-run":
      return STATUS.wait;
    case "unsupported":
      return STATUS.unsupported;
    default:
      return null;
  }
}

function messageNode(msg, ansi, wide) {
  const req = msg.request;
  const resp = msg.response ?? msg.orphanResponse;
  const from = midTrunc(req?.from_agent ?? "-", 12);
  const to = midTrunc(req?.to_agent ?? "-", 12);
  const what = midTrunc(`${req?.type ?? ""} ${req?.op ?? ""}`.trim() || "-", wide ? 30 : 22);
  const status = (resp?.status ?? req?.status ?? "sent");
  let entry = STATUS.wait;
  if (status === "completed" || status === "done" || status === "pass") entry = STATUS.pass;
  else if (status === "failed" || status === "fail") entry = STATUS.fail;
  const glyph = paint(entry.color, entry.glyph, ansi);
  const badge = paint(entry.color, entry.badge, ansi);
  const dur = resp?.duration_ms != null ? ` ${duration(resp.duration_ms)}` : "";
  return {
    id: msg.id,
    line: `${TREE_TOKENS.expanded} ${glyph} msg ${midTrunc(msg.id, 8)} ${from}->${to} ${what} ${badge}${dur}`,
    from,
    to,
  };
}

function callRow(call, ansi, prefix) {
  const start = call.start;
  const result = call.result;
  const cmd = midTrunc(start?.command ?? result?.command ?? "-", 28);
  let entry = STATUS.running;
  let dur = "";
  if (result) {
    entry = resultStatus(result);
    dur = ` ${duration(result.duration_ms ?? 0)}`;
  }
  const glyph = entry ? paint(entry.color, entry.glyph, ansi) : "";
  const badge = entry ? paint(entry.color, entry.badge, ansi) : "";
  const line = `${prefix} ${glyph} F ${midTrunc(call.callId, 10)} ${cmd} ${badge}${dur}`;
  const sub = [];
  for (const dep of call.deps ?? []) {
    const attempt = dep.max_attempts != null ? `${dep.attempt}/${dep.max_attempts}` : `${dep.attempt}`;
    sub.push(`${" ".repeat(prefix.length)} ${paint(STATUS.dep.color, STATUS.dep.glyph, ansi)} ${paint(STATUS.dep.color, "DEP", ansi)} attempt=${attempt} ${dep.missing ?? dep.phase ?? ""}`);
  }
  for (const oom of call.ooms ?? []) {
    sub.push(`${" ".repeat(prefix.length)} ${paint(STATUS.oom.color, STATUS.oom.glyph, ansi)} ${paint(STATUS.oom.color, "OOM", ansi)} bump_to=${oom.bump_to_memory_mib ?? "?"}Mi phase=${oom.phase}`);
  }
  return [line, ...sub];
}

function subtreeSummary(calls, ansi, wide) {
  const results = calls.map((c) => c.result).filter(Boolean);
  const pass = results.filter((r) => r.status === "pass").length;
  const fail = results.filter((r) => r.status === "fail").length;
  const dep = calls.reduce((n, c) => n + (c.deps?.length ?? 0), 0);
  return paint(STATUS.wait.color, `(${TREE_TOKENS.collapsed} ${results.length} calls: ${pass} pass${fail ? `, ${fail} fail` : ""}${dep ? `, ${dep} dep-rec` : ""})`, ansi || undefined);
}

export function renderV3(store, opts = {}) {
  const ansi = opts.ansi === true;
  const wide = (opts.cols ?? 120) >= 100;
  const rows = opts.rows ?? 32;
  const lines = [];
  lines.push(chromeLine({ ...opts, viewId: "3", viewTitle: " Run " }));
  lines.push("");
  lines.push(" A2A Message Flow (hero)");

  const flow = [];
  const messages = [...store.messages.values()].sort((a, b) => {
    const ta = a.request?.ts ?? "";
    const tb = b.request?.ts ?? "";
    return String(ta).localeCompare(String(tb));
  });
  for (const msg of messages) {
    if (msg.orphanResponse && !msg.request) {
      flow.push({ line: `${TREE_TOKENS.last} ${paint(STATUS.fail.color, STATUS.fail.glyph, ansi)} response without request msg=${midTrunc(msg.id, 8)}`, collapse: false });
      continue;
    }
    const node = messageNode(msg, ansi, wide);
    flow.push({ line: node.line, collapse: false });
    const children = [...store.calls.values()].filter((c) => (c.start?.parent_message_id ?? c.result?.parent_message_id ?? c.deps?.[0]?.parent_message_id) === msg.id);
    children.sort((x, y) => String(x.start?.ts ?? "").localeCompare(String(y.start?.ts ?? "")));
    let childAggregator = null;
    const doneChildren = children.filter((c) => c.result);
    if (opts.collapseCompleted && doneChildren.length > 1 &&
      doneChildren.length === children.length && children.length > 0) {
      childAggregator = `   ${TREE_TOKENS.branch} ${subtreeSummary(children, ansi, wide)}`;
    }
    for (const child of children) {
      const rowsForChild = callRow(child, ansi, `   ${TREE_TOKENS.branch}`);
      flow.push({ line: rowsForChild[0], collapse: false });
      for (const subline of rowsForChild.slice(1)) flow.push({ line: subline, collapse: false });
    }
    if (childAggregator) flow.push({ line: childAggregator, collapse: false });
  }
  if (flow.length === 0) flow.push({ line: "  (no A2A messages yet)" });
  lines.push(...flow.map((f) => f.line));

  lines.push("");
  lines.push(" Per-Agent Stats  (SENT/RCV/CALLS)");
  for (const [slug, stats] of Object.entries(countsSummary(store).stats)) {
    lines.push(`  ${midTrunc(slug, 16).padEnd(17)} SENT ${stats.sent} RCV ${stats.recv} CALLS ${stats.calls}`);
  }

  const wip = [...store.sandboxes.values()].filter((s) => s.state !== "destroyed" && s.state !== "ready");
  if (wide) {
    lines.push("");
    lines.push(" Sandbox & Agent WIP Map");
    if (!wip.length) lines.push("  (idle)");
    for (const s of wip) {
      lines.push(`  ${midTrunc(s.sandbox_id, 10)} ${s.state} ${s.active_command_summary ? midTrunc(s.active_command_summary, 24) : ""} ttl=${s.ttl_seconds}s`);
    }
  } else if (wip.length) {
    const pill = wip.map((s) => `${midTrunc(s.sandbox_id, 8)}:${s.state}`).join(" ");
    lines.push(`  [pill] ${pill}`);
  }

  const selected = opts.selectedCall;
  if (wide || rows > 28) {
    const preview = (opts.previewStream === undefined
      ? store.rawChunks
      : (opts.preview ?? [])).slice(-4);
    lines.push("");
    lines.push(wide ? " Selected Call Preview (throttled ≤5 Hz)" : " Call Preview");
    if (!preview.length) lines.push("  (no stream preview yet)");
    for (const p of preview) {
      const stream = (p.stream ?? "stdout").padEnd(6);
      const text = cap(p.chunk ?? "", selected ? 60 : 48);
      lines.push(`   ${stream}| ${text}`);
    }
  }

  const recovery = [];
  for (const call of store.calls.values()) {
    for (const dep of call.deps ?? []) recovery.push({ tag: "DEP", entry: STATUS.dep, text: `${midTrunc(call.callId, 10)} attempt=${dep.attempt}/${dep.max_attempts ?? "?"} ${dep.missing ?? ""} ${dep.outcome ?? ""}` });
    for (const oom of call.ooms ?? []) recovery.push({ tag: "OOM", entry: STATUS.oom, text: `${midTrunc(call.callId, 10)} phase=${oom.phase} bump_to=${oom.bump_to_memory_mib}Mi` });
    if (call.result?.status === "fail") recovery.push({ tag: "FAIL", entry: STATUS.fail, text: `${midTrunc(call.callId, 10)} ${cap(call.result.command ?? "", 30)}` });
  }
  const recoveryCap = rows <= 24 ? 3 : 6;
  if (recovery.length > 0) {
    lines.push("");
    lines.push(` Recovery & Lifecycle Strip`);
    for (const item of recovery.slice(-recoveryCap)) {
      lines.push(`  ${paint(item.entry.color, item.entry.glyph, ansi)} ${item.tag} ${item.text}`);
    }
  }

  const counters = countsBar(store, opts);
  lines.push("");
  lines.push(` agent=${opts.agentFilter ?? "all"} verbosity=L${opts.verbosity ?? 1} ${counters}`);

  let out = constrain(lines, { cols: opts.cols ?? 120, rows, keepTail: 0 });
  const flowRows = flow.length;
  if (rows <= 24 && out.length < flowRows) {
    out = out.slice(0, Math.max(12, out.length - 1));
  }
  return out;
}

function countsBar(store, opts) {
  const results = [...store.calls.values()].map((c) => c.result).filter(Boolean);
  const pass = results.filter((r) => r.status === "pass").length;
  const fail = results.filter((r) => r.status === "fail").length;
  const running = [...store.calls.values()].filter((c) => !c.result).length;
  const reported = Number.isSafeInteger(store.run?.tool_calls) ? store.run.tool_calls : 0;
  return `calls=${results.length + reported} pass=${pass} fail=${fail} running=${running} msgs=${store.messages.size}`;
}

export const v3CollapseRule = "80x24: hide Call Preview -> WIP map to pill strip -> recovery strip capped 3 rows -> message flow gets full width (>=12 rows)";
