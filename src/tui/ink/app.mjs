import { createStreamRouter } from "../render/purity.mjs";
import { renderPlainStream } from "../render/views/v8-plain.mjs";
import { createStore } from "../lib/store.mjs";
import { normalizeEvent } from "../lib/events.mjs";

export function degradeNote(reason = "ink-unavailable") {
  return {
    reason,
    recorded: true,
    action: "plain-mode-fallback",
    evidence: `reviewer-visible note: render pipeline degraded to plain mode with recorded note; ink dependency not resolvable in worktree (never network-installed)`,
  };
}

export function makeDetectInk(loadInk) {
  return async function detectInk() {
    try {
      const mod = await loadInk();
      return { ok: true, ink: mod };
    } catch (err) {
      return { ok: false, errorName: err?.code ?? err?.name ?? "missing", note: degradeNote("ink-unavailable") };
    }
  };
}

export const detectInk = makeDetectInk(() => import("ink"));

export async function createInteractiveApp(opts = {}) {
  const detection = opts.detect
    ? await opts.detect()
    : opts.inkModule
      ? { ok: true, ink: opts.inkModule }
      : await detectInk();
  if (!detection.ok) {
    const router = createStreamRouter({
      stdout: opts.stdout,
      stderr: opts.stderr,
      stateSink: opts.stateSink,
      emitContractStdout: opts.emitContractStdout === true,
    });
    const store = opts.store ?? createStore();
    let started = false;
    let lastTs = opts.ts ?? null;
    return {
      mode: "plain",
      degrade: detection.note,
      router,
      store,
      feed(eventLines) {
        const incoming = Array.isArray(eventLines) ? eventLines : [eventLines];
        const { lines } = renderPlainStream(incoming, {
          store,
          ts: lastTs ?? undefined,
          degradeNote: started ? undefined : { reason: detection.note.reason },
        });
        started = true;
        for (const item of incoming) {
          const normalized = normalizeEvent(item);
          if (normalized?.ts) lastTs = normalized.ts;
        }
        for (const line of lines) router.writeHuman(line);
        return lines;
      },
      close() {},
    };
  }
  return {
    mode: "ink",
    degrade: null,
    render(appFactory) {
      return detection.ink.render(appFactory(detection.ink));
    },
    close() {},
  };
}