import { STATUS, TREE_TOKENS } from "../../lib/glyphs.mjs";
import { paint } from "../../lib/ansi.mjs";
import { midTrunc } from "../../lib/timefmt.mjs";
import { constrain, chromeLine } from "./layout.mjs";

function agentRow(agent, ansi, wide, opts) {
  const row = agent.row;
  if (!row) return null;
  const state = row.sandbox_id ? (row.health_last_verified ? STATUS.pass : STATUS.wait) : STATUS.wait;
  const glyph = paint(state.color, state.glyph, ansi);
  const slug = midTrunc(row.agent_slug, wide ? 16 : 12);
  const kind = midTrunc(row.registry_kind ?? "host-process", 10);
  const root = midTrunc((row.root_kind && row.root_kind === "repository") || row.project_root ? "repository" : "standalone", 10);
  const access = row.access ?? "ro";
  const sandbox = row.sandbox_id ? midTrunc(row.sandbox_id, 8) : "none";
  const health = row.health_last_verified ? paint(STATUS.pass.color, "ok", ansi) : paint(STATUS.wait.color, "--", ansi);
  let line = `  ${glyph} ${slug.padEnd(wide ? 16 : 12)} ${kind} ${row.agent_card_url ? "y" : "n"}`;
  line += ` ${root.padEnd(10)} ${access.padEnd(4)} ${sandbox.padEnd(8)} ${health}`;
  if (wide && agent.card) {
    const skills = (agent.card.skills ?? []).map((s) => (typeof s === "string" ? s : s?.id)).filter(Boolean).slice(0, 3).join(",");
    let caps = "none";
    if (agent.card.capabilities) {
      const entries = Object.entries(agent.card.capabilities).filter(([, v]) => v === true).map(([k]) => k);
      caps = entries.slice(0, 2).join(",") || "none";
    }
    line += ` skills=${skills || "-"} caps=${caps}`;
  }
  return line;
}

function sandboxLink(sandbox, ansi, wide) {
  const state = sandbox.state;
  let link = TREE_TOKENS.linkIdle;
  let entry = STATUS.wait;
  if (state === "in-use" || state === "busy") {
    link = TREE_TOKENS.linkActive;
    entry = STATUS.inuse;
  } else if (state === "destroyed") {
    link = TREE_TOKENS.linkDestroyed;
    entry = STATUS.destroyed;
  } else if (state === "creating") {
    link = TREE_TOKENS.linkCreating;
    entry = STATUS.creating;
  } else if (state === "ready") {
    entry = STATUS.pass;
  }
  const glyph = paint(entry.color, entry.glyph, ansi);
  const agent = midTrunc(sandbox.agent_slug ?? "-", wide ? 14 : 10);
  const sid = midTrunc(sandbox.sandbox_id, 10);
  const image = wide ? midTrunc(sandbox.image ?? "-", 16) : null;
  const live = sandbox.active_call_id ? paint(STATUS.busy.color, STATUS.busy.badge, ansi) : "";
  let line = `  ${glyph} ${sid} ${agent} ${paint(entry.color, link, ansi)} state=${sandbox.state} ${entry.badge} ${live}`;
  if (image) line += ` ${image}`;
  if (wide) line += ` ttl=${sandbox.ttl_seconds}s`;
  else line += ` ttl=${sandbox.ttl_seconds}`;
  if (sandbox.active_command_summary) line += ` ${midTrunc(sandbox.active_command_summary, wide ? 18 : 10)}`;
  return line;
}

export function renderV2(store, opts = {}) {
  const ansi = opts.ansi === true;
  const wide = (opts.cols ?? 120) >= 100;
  const lines = [];
  lines.push(chromeLine({ ...opts, viewId: "2", viewTitle: " Topology " }));
  lines.push("");
  lines.push(wide
    ? " Agents  (slug, root, access, sandbox, skills, caps)"
    : " Agents  (80x24: root/access/caps collapsed)");
  for (const agent of store.agents.values()) {
    const row = agentRow(agent, ansi, wide, opts);
    if (row) lines.push(row);
  }
  if (store.agents.size === 0) lines.push("  (no registered agents)");
  lines.push("");
  lines.push(" A2A Routing");
  const workers = [...store.agents.values()].filter(agent => agent.row?.registry_kind === 'repository');
  if (workers.length === 0) lines.push("  (no repository workers)");
  for (const worker of workers) lines.push(`  orchestrator → ${worker.slug}`);
  lines.push("");
  lines.push(wide ? " Agent ↔ Sandbox Map" : " Agent ↔ Sandbox Map (image collapsed)");
  for (const sandbox of store.sandboxes.values()) {
    lines.push(sandboxLink(sandbox, ansi, wide));
  }
  if (store.sandboxes.size === 0) lines.push("  (no sandboxes)");
  lines.push("");
  if (!wide) {
    lines.push(" Summary (1 row)");
    const first = [...store.agents.values()][0];
    lines.push(`  ${first ? `${midTrunc(first.row?.agent_slug ?? first.slug, 12)} ${first.row?.transport ?? "A2A JSON-RPC"}` : "-"}`);
  } else {
    lines.push(" Selected Link Summary");
    const agent = [...store.agents.values()].find((a) => a.slug === opts.selectedAgent) ?? [...store.agents.values()][0];
    if (agent?.row) {
      lines.push(`  card      ${midTrunc(agent.row.agent_card_url ?? "-", 48)}`);
      lines.push(`  transport ${agent.row.transport ?? "A2A JSON-RPC"}  host_pid=${agent.row.host_pid ?? "-"}  health=${agent.row.health_last_verified ?? "-"}`);
      if (agent.mostRecentSandbox) {
        const sbx = agent.mostRecentSandbox;
        lines.push(`  sandbox   ${midTrunc(sbx.sandbox_id, 10)} ${sbx.state} ${sbx.image ?? ""} cpu=${sbx.cpu ?? "-"} mem=${sbx.memory_mib ?? "-"}Mi`);
      }
    } else {
      lines.push("  (select an agent)");
    }
  }
  return constrain(lines, { cols: opts.cols ?? 120, rows: opts.rows ?? 32, keepTail: opts.rows <= 24 ? 0 : undefined });
}

export const v2CollapseRule = "80x24: drop root/access/skills/caps columns; sandbox map drops image, TTL inline; summary collapses to 1 row";
