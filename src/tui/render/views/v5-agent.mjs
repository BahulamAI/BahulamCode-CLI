import { STATUS } from "../../lib/glyphs.mjs";
import { paint } from "../../lib/ansi.mjs";
import { midTrunc } from "../../lib/timefmt.mjs";
import { constrain, chromeLine } from "./layout.mjs";

export function renderV5(store, opts = {}) {
  const ansi = opts.ansi === true;
  const wide = (opts.cols ?? 120) >= 100;
  const rows = opts.rows ?? 32;
  const slug = opts.selectedAgent;
  const agent = store.agents.get(slug);
  const lines = [];
  lines.push(chromeLine({ ...opts, viewId: "5", viewTitle: " Agent Detail " }));
  lines.push("");
  if (!agent) {
    lines.push(" (no agent selected — V2 Enter or V3 a)");
    return constrain(lines, { cols: opts.cols ?? 120, rows, keepTail: 0 });
  }
  const row = agent.row;
  const card = agent.card;
  const stats = agent.stats ?? { sent: 0, recv: 0, calls: 0, installs: 0, ooms: 0 };

  if (wide) {
    lines.push(" Identity & Agent Card");
    if (row) {
      lines.push(`  slug      ${row.agent_slug}`);
      lines.push(`  kind      ${row.registry_kind ?? "-"}`);
      lines.push(`  card      ${row.agent_card_url ?? "-"}`);
      lines.push(`  transport ${row.transport ?? "A2A JSON-RPC"}`);
      lines.push(`  host_pid  ${row.host_pid ?? "-"}`);
      lines.push(`  health    ${row.health_last_verified ?? "-"}`);
    }
    if (card) {
      lines.push(`  name      ${card.name ?? row?.agent_slug ?? "-"}`);
      const skills = (card.skills ?? []).map((s) => (typeof s === "string" ? s : `${s.id}:${s.name}`)).join(", ");
      lines.push(`  skills    ${skills || "-"}`);
      const caps = card.capabilities ? Object.entries(card.capabilities).map(([k, v]) => `${k}=${v}`).join(" ") : "-";
      lines.push(`  caps      ${caps}`);
    }
  } else {
    lines.push(" [i] identity (tab)");
    lines.push(`  ${agent.slug} ${row?.registry_kind ?? ""} ${row?.agent_card_url ?? "-"}`);
  }

  lines.push("");
  lines.push(" Owned Session Sandbox");
  const sbx = agent.mostRecentSandbox;
  if (sbx) {
    lines.push(`  ${midTrunc(sbx.sandbox_id, 10)} state=${sbx.state} image=${sbx.image ?? "-"} cpu=${sbx.cpu ?? "-"} mem=${sbx.memory_mib ?? "-"}Mi ttl=${sbx.ttl_seconds}s`);
  } else if (row && row.sandbox_id === null) {
    lines.push("  No sandbox assigned (host-only)");
  } else if (row && row.sandbox_id) {
    lines.push(`  ${row.sandbox_id} (assigned)`);
  } else {
    lines.push("  -");
  }
  const anyBump = [...store.calls.values()].some((c) => (c.result?.bump_to_memory_mib ?? null) != null || (c.ooms?.length ?? 0) > 0);
  if (anyBump) lines.push(`  ${paint(STATUS.oom.color, "[BUMP USED 1/1]", ansi)}`);

  lines.push("");
  lines.push(" Session Stats");
  lines.push(`  SENT ${stats.sent} RCV ${stats.recv} CALLS ${stats.calls} DEP ${stats.installs} OOM ${stats.ooms}`);

  lines.push("");
  lines.push(" Agent Messages & Calls");
  const own = [...store.messages.values()].filter((m) => m.request && (m.request.from_agent === slug || m.request.to_agent === slug));
  const callEvents = [...store.calls.values()].filter((c) => (c.start?.agent_slug ?? c.result?.agent_slug) === slug);
  for (const msg of own) {
    const dir = msg.request.from_agent === slug ? "IN " : "OUT";
    const color = msg.request.from_agent === slug ? "brightCyan" : "brightGreen";
    lines.push(`  ${dir} ${paint(color, ">", ansi)} msg ${midTrunc(msg.id, 8)} ${midTrunc(msg.request.from_agent ?? "", 10)} -> ${midTrunc(msg.request.to_agent ?? "", 10)}`);
  }
  for (const call of callEvents) {
    const entry = call.result ? (call.result.status === "pass" ? STATUS.pass : STATUS.fail) : STATUS.running;
    lines.push(`  call ${midTrunc(call.callId, 10)} ${paint(entry.color, entry.glyph, ansi)} ${entry.label}`);
  }
  return constrain(lines, { cols: opts.cols ?? 120, rows, keepTail: rows <= 24 ? 6 : 0 });
}

export const v5CollapseRule = "80x24: two full-width tabs [i] identity/sandbox/stats, [m] messages/calls";