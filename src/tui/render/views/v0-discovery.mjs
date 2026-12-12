import { STATUS, spinnerFrame } from "../../lib/glyphs.mjs";
import { paint } from "../../lib/ansi.mjs";
import { midTrunc } from "../../lib/timefmt.mjs";
import { constrain, chromeLine } from "./layout.mjs";

/**
 * v0 — Workbench discovery / init screen.
 *
 * Renders repot discovery + agent startup progress as a live checklist:
 *   Scanning for repositories…
 *   ✓ csv-tools
 *   ✓ notes-api
 *   ✓ orchestrator started (:8777)
 *   ✓ worker csv-tools started (:38679)
 *   ● Sandbox ready  (or ● Waiting for agents…)
 *
 * Consumes `store.discovery` (filled by W_repo_discovered / W_agent_* events).
 */

export function renderV0(store, opts = {}) {
  const ansi = opts.ansi === true;
  const d = store.discovery ?? { repos: [], agents: [], status: "scanning", orchestratorPort: null, complete: false };
  const lines = [];
  lines.push(chromeLine({ ...opts, viewId: "0", viewTitle: " Workbench Setup " }));
  lines.push("");
  lines.push(" Repositories");
  if (d.repos.length === 0) {
    lines.push(`  ${paint(STATUS.running.color, spinnerFrame(opts.tick ?? 0, opts.ascii === true), ansi)} Scanning for repositories…`);
  } else {
    for (const repo of d.repos) {
      lines.push(`  ${paint(STATUS.pass.color, STATUS.pass.glyph, ansi)} ${repo.name ?? repo.root}`);
    }
  }
  lines.push("");

  lines.push(" Agents");
  if (d.agents.length === 0) {
    lines.push(`  ${paint(STATUS.wait.color, STATUS.wait.glyph, ansi)} waiting for agents…`);
  } else {
    for (const agent of d.agents) {
      const isOrch = agent.slug === "orchestrator";
      const label = isOrch
        ? "orchestrator"
        : `worker ${midTrunc(agent.repo ?? agent.slug ?? "", 28)}`;
      const port = agent.port != null ? `:${agent.port}` : "";
      const st = agent.ok ? STATUS.pass : (d.complete ? STATUS.fail : STATUS.running);
      const glyph = agent.ok ? st.glyph : (d.complete ? st.glyph : spinnerFrame(opts.tick ?? 0, opts.ascii === true));
      lines.push(`  ${paint(st.color, glyph, ansi)} ${label} (${midTrunc(String(agent.slug), 16)})${port}`);
    }
  }
  lines.push("");

  lines.push(" Runtime");
  if (!d.complete) {
    const orch = d.agents.find((a) => a.slug === "orchestrator" && a.ok);
    const workersOk = d.agents.filter((a) => a.slug !== "orchestrator" && a.ok).length;
    lines.push(`  ${paint(STATUS.running.color, spinnerFrame(opts.tick ?? 0, opts.ascii === true), ansi)} ${orch ? "orchestrator ready; " : ""}waiting for agents… (${workersOk}/${Math.max(d.agents.length - 1, 0)} workers ready)`);
  } else if (d.allHealthy) {
    lines.push(`  ${paint(STATUS.pass.color, STATUS.pass.glyph, ansi)} Sandbox ready — ${d.agents.length} agent(s) healthy`);
  } else {
    lines.push(`  ${paint(STATUS.fail.color, STATUS.fail.glyph, ansi)} Discovery failed`);
  }
  lines.push("");
  if (d.complete && d.allHealthy) {
    lines.push(`  ${paint(STATUS.pass.color, "● Ready", ansi)} input loop arrives in Phase 3`);
  } else if (d.complete) {
    lines.push(`  ${paint(STATUS.fail.color, "✗ Failed", ansi)} see log for details`);
  }

  return constrain(lines, { cols: opts.cols ?? 120, rows: opts.rows ?? 32, keepTail: opts.rows <= 24 ? 0 : undefined });
}

export const v0CollapseRule = "discovery right pane collapses to the repos + agents checklist";