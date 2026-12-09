import { STATUS, spinnerFrame } from "../../lib/glyphs.mjs";
import { paint } from "../../lib/ansi.mjs";
import { duration, midTrunc } from "../../lib/timefmt.mjs";
import { colClip, constrain, chromeLine } from "./layout.mjs";

const STEP_NAMES = ["probe", "peer-token", "agents", "registry", "sandboxes", "health"];

function statusEntry(status) {
  switch (status) {
    case "done":
    case "pass":
      return STATUS.pass;
    case "running":
      return STATUS.running;
    case "failed":
    case "fail":
      return STATUS.fail;
    case "wait":
    case "pending":
      return STATUS.wait;
    default:
      return STATUS.wait;
  }
}

export function renderV1(store, opts = {}) {
  const ansi = opts.ansi === true;
  const wide = (opts.cols ?? 120) >= 100;
  const lines = [];
  lines.push(chromeLine({ ...opts, viewId: "1", viewTitle: " Init " }));
  lines.push("");

  const steps = [...store.initEvents].sort((a, b) => (a.step ?? 0) - (b.step ?? 0));
  const byStep = new Map(steps.map((s) => [s.step, s]));
  const last = steps.length ? steps[steps.length - 1] : null;
  const spinner = spinnerFrame(opts.tick ?? 0, opts.ascii === true);

  lines.push(" Setup Pipeline");
  for (let step = 1; step <= 6; step += 1) {
    const event = byStep.get(step);
    const name = event?.name ?? STEP_NAMES[step - 1] ?? `step-${step}`;
    const status = event?.status ?? "wait";
    const entry = statusEntry(status);
    const glyph = status === "running" ? paint(STATUS.running.color, spinner, ansi) : entry.glyph;
    const badge = paint(entry.color, entry.badge, ansi);
    const dur = event?.duration_ms != null ? duration(event.duration_ms) : "";
    lines.push(`  ${glyph} ${String(step).padStart(1)}/6 ${name.padEnd(11)} ${badge} ${dur}`);
  }

  lines.push("");
  lines.push(" Artifacts & Health");
  const stepsWithPaths = steps.filter((s) => s.path);
  if (!stepsWithPaths.length) lines.push("  (no paths recorded yet)");
  for (const s of stepsWithPaths) {
    lines.push(`  ${s.name} -> ${midTrunc(s.path ?? "", 48)}`);
  }
  if (last) {
    if (last.probe_url) lines.push(`  probe ${last.probe_url} http=${last.probe_http_status ?? "?"}`);
    if (last.peer_token_issued != null) lines.push(`  peer-token issued=${last.peer_token_issued}`);
    if (last.agents_total_count != null) {
      lines.push(`  agents ${last.agents_started_count ?? 0}/${last.agents_total_count} started`);
    }
  }

  lines.push("");
  lines.push(" Selected Step Detail");
  const focus = byStep.get(opts.selectedStep ?? 1);
  if (focus) {
    lines.push(`  ${focus.name}: ${focus.status} (${duration(focus.duration_ms ?? 0)})`);
    if (focus.detail) lines.push(`  ${midTrunc(focus.detail, wide ? 96 : 48)}`);
  } else {
    lines.push("  (use j/k to select a step)");
  }

  if (!wide) {
    const strip = [];
    if (last?.probe_url) strip.push(`health ${last.probe_url} http=${last.probe_http_status ?? "?"}`);
    if (last?.agents_total_count != null) strip.push(`${last.agents_started_count ?? 0}/${last.agents_total_count} agents ready`);
    else strip.push(`agents ready until bootstrap`);
    const selected = byStep.get(opts.selectedStep ?? 1);
    if (selected?.path) strip.push(`path ${midTrunc(selected.path, 40)}`);
    lines.push("");
    lines.push(" [80x24 strip]");
    for (const row of strip) lines.push(`  ${row}`);
  }

  return constrain(lines, { cols: opts.cols ?? 120, rows: opts.rows ?? 32, keepTail: opts.rows <= 24 ? 0 : undefined });
}

export const v1CollapseRule = "right pane collapses to a 5-row strip (health URL, agents-ready count, selected path)";