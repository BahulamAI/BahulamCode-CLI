import { renderPlainStream, renderV8, storeCounts } from "./render/views/v8-plain.mjs";
import { renderV0 } from "./render/views/v0-discovery.mjs";
import { renderV1 } from "./render/views/v1-init.mjs";
import { renderV2 } from "./render/views/v2-topology.mjs";
import { renderV3 } from "./render/views/v3-run.mjs";
import { renderV4 } from "./render/views/v4-call.mjs";
import { renderV5 } from "./render/views/v5-agent.mjs";
import { renderV6 } from "./render/views/v6-log.mjs";
import { renderV7 } from "./render/views/v7-result.mjs";

export { STATUS, LOCAL_BADGE, SPINNERS, MEMORY_CELLS, TREE_TOKENS, memoryGauge, spinnerFrame } from "./lib/glyphs.mjs";
export { colorEnabled, paint, stripAnsi, ANSI_PATTERN } from "./lib/ansi.mjs";
export { isoUtc, clockInteractive, clockRelative, duration, midTrunc, leftTruncPath, cap, quoteLogfmt } from "./lib/timefmt.mjs";
export { KIND, normalizeEvent, attachBus, jsonlSource, jsonlSourceSync } from "./lib/events.mjs";
export { createStore, apply, countsSummary, TIMELINE_CAP } from "./lib/store.mjs";
export { createChunkThrottle } from "./lib/chunk-throttle.mjs";
export { FOLLOW, PAUSED, createFollowState, onUserScroll, toggleFollow, jumpLatest, renderFollowBadge } from "./lib/follow.mjs";
export { normalizeUsage, formatTokenCount, formatCostUsd, formatUsageMeter } from "./lib/usage.mjs";
export { renderLogfmtLines, renderTeardownLine } from "./render/logfmt.mjs";
export { createStreamRouter } from "./render/purity.mjs";
export { renderPlainStream, storeCounts };
export { renderV0, v0CollapseRule } from "./render/views/v0-discovery.mjs";
export { renderV1, v1CollapseRule } from "./render/views/v1-init.mjs";
export { renderV2, v2CollapseRule } from "./render/views/v2-topology.mjs";
export { renderV3, v3CollapseRule } from "./render/views/v3-run.mjs";
export { renderV4, v4CollapseRule } from "./render/views/v4-call.mjs";
export { renderV5, v5CollapseRule } from "./render/views/v5-agent.mjs";
export { renderV6, v6CollapseRule } from "./render/views/v6-log.mjs";
export { renderV7, isTerminalRun, retentionUntilQ, v7CollapseRule } from "./render/views/v7-result.mjs";
export { renderV8 } from './render/views/v8-plain.mjs';
export { constrain, colClip, chromeLine, envAnsi } from "./render/views/layout.mjs";
export { pickMode, viewForStage, colorsFor, localBadgeChrome } from "./render/view-router.mjs";
export { createInteractiveApp, renderInkFrame, detectInk, makeDetectInk, degradeNote } from "./ink/app.mjs";
export { attemptInteractive } from "./ink/degrade.mjs";

export const TUI_VERSION = "1.0.0";

export const RENDER_API = {
  name: "bahulam-tui render pipeline",
  note: "stable surface imported by cli-loop for replay (AC-15 byte-identical event sequence)",
  renderPlainStream,
};

export function renderView(viewId, store, opts = {}) {
  const views = {
    "0": renderV0,
    "1": renderV1,
    "2": renderV2,
    "3": renderV3,
    "4": renderV4,
    "5": renderV5,
    "6": renderV6,
    "7": renderV7,
    "8": renderV8,
  };
  const fn = views[String(viewId)];
  if (!fn) return [];
  return fn(store, opts);
}
