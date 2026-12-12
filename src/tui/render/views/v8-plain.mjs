import { KIND } from "../../lib/events.mjs";
import { createStore, apply } from "../../lib/store.mjs";
import { renderLogfmtLines, renderTeardownLine } from "../logfmt.mjs";
import { normalizeEvent } from "../../lib/events.mjs";
import { isoUtc } from "../../lib/timefmt.mjs";
import { chromeLine, constrain } from './layout.mjs';

/** Read-only log view of events already applied to the interactive store. */
export function renderV8(store, opts = {}) {
  const lines = [chromeLine({ ...opts, viewId: '8', viewTitle: ' Plain Log ' }), ''];
  for (const event of store.timeline) {
    lines.push(...renderLogfmtLines(event, { counts: storeCounts(store), ts: event.ts }));
  }
  if (store.timeline.length === 0) lines.push('  (no events yet)');
  return constrain(lines, { cols: opts.cols ?? 120, rows: opts.rows ?? 32 });
}

export function renderPlainStream(events, opts = {}) {
  const store = opts.store ?? createStore();
  const lines = [];
  let lastTs = opts.ts ?? null;
  if (opts.degradeNote) {
    const noteTs = opts.degradeNote.ts ?? lastTs;
    lines.push(`${isoUtc(noteTs)} [S0] PLAIN mode=fallback reason=${opts.degradeNote.reason ?? "ink-unavailable"}`);
    lastTs = noteTs;
  }
  for (const raw of events) {
    if (opts.onBeforeEvent) opts.onBeforeEvent(raw, lines.length);
    const event = normalizeEvent(raw);
    if (!event) continue;
    const eventTs = event.ts ?? lastTs;
    if (eventTs) lastTs = eventTs;
    apply(store, event);
    const counts = storeCounts(store);
    for (const line of renderLogfmtLines(event, { verbose: opts.verbose === true, counts, ts: eventTs ?? undefined })) {
      lines.push(line);
    }
    if (event.kind === KIND.RUN) {
      const teardown = renderTeardownLine(store, { ts: eventTs ?? undefined });
      if (teardown) lines.push(teardown);
    }
  }
  return { lines, store };
}

export function storeCounts(store) {
  const msgs = store.messages.size;
  const calls = [...store.calls.values()].filter((c) => c.result).length;
  const installs = [...store.calls.values()].reduce((n, c) => n + (c.deps?.length ?? 0), 0);
  const ooms = [...store.calls.values()].reduce((n, c) => n + (c.ooms?.length ?? 0), 0);
  return { msgs, calls, installs, ooms };
}

export const v8CollapseRule = "plain mode: zero ANSI logfmt, per-line flush, one line per event; DEP/INSTALL/TEARDOWN lines inline";
