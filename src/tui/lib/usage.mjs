/**
 * Cost / model-usage meter formatting for the workbench session.
 *
 * The usage object travels worker → orchestrator → session inside the A2A
 * `artifact.metadata.usage` payload. These helpers turn it into the same
 * compact meter the Rust TUI renders, e.g.:
 *
 *     18.7K in · 4 out · $0.0026 · deepseek/deepseek-chat-v3-0324
 *
 * Token counts use the Rust TUI's uppercase K/M suffixes; cost is trimmed to
 * four decimals. Every helper is null-safe so a missing or zeroed usage object
 * never crashes a frame render.
 */

import { midTrunc } from "./timefmt.mjs";

/** Numeric fields arrive under several names depending on the hop/producer. */
function num(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Coerce any usage shape into the canonical `{ input_tokens, output_tokens,
 * cost_usd, model }` record, or `null` when nothing usable is present.
 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const input = num(usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? usage.total_input_tokens);
  const output = num(usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens ?? usage.total_output_tokens);
  const cost = num(usage.cost_usd ?? usage.costUsd ?? usage.total_cost_usd ?? usage.total_cost ?? usage.cost);
  const model = typeof usage.model === "string" && usage.model.trim() ? usage.model.trim() : null;
  // An empty/zeroed payload (nothing reported on any hop) is "no usage".
  const hasValue = (input ?? 0) > 0 || (output ?? 0) > 0 || (cost ?? 0) > 0 || Boolean(model);
  if (!hasValue) return null;
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    cost_usd: cost ?? 0,
    model,
  };
}

function stripDotZero(s) {
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/** `42` → `42`, `18700` → `18.7K`, `1500000` → `1.5M` (uppercase, like Rust). */
export function formatTokenCount(tokens) {
  const v = Number(tokens);
  if (!Number.isFinite(v) || v < 0) return "0";
  if (v >= 999_950) return `${stripDotZero((v / 1_000_000).toFixed(1))}M`;
  if (v >= 1000) return `${stripDotZero((v / 1000).toFixed(1))}K`;
  return String(Math.round(v));
}

/** `0.0026` → `$0.0026`; returns null when the value is absent/negative. */
export function formatCostUsd(cost) {
  const v = Number(cost);
  if (!Number.isFinite(v) || v < 0) return null;
  return `$${v.toFixed(4)}`;
}

/**
 * Render the full one-line meter, or `null` when there is no usage to report.
 * Empty segments are dropped so a missing model or cost never breaks the line.
 */
export function formatUsageMeter(rawUsage) {
  const usage = normalizeUsage(rawUsage);
  if (!usage) return null;
  const parts = [
    `${formatTokenCount(usage.input_tokens)} in`,
    `${formatTokenCount(usage.output_tokens)} out`,
  ];
  const cost = formatCostUsd(usage.cost_usd);
  if (cost !== null && usage.cost_usd > 0) parts.push(cost);
  if (usage.model) parts.push(midTrunc(usage.model, 40));
  return parts.join(" · ");
}