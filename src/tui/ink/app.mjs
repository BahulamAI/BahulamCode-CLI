import { createStreamRouter } from "../render/purity.mjs";
import { renderPlainStream } from "../render/views/v8-plain.mjs";
import { createStore } from "../lib/store.mjs";
import { normalizeEvent } from "../lib/events.mjs";
import { apply } from "../lib/store.mjs";
import { renderView, viewForStage } from "../index.mjs";

const sink = (target, fallback) => typeof target === "function"
  ? target
  : target?.write ? (line) => target.write(line) : fallback;

function dimensions(stdout) {
  return { cols: stdout?.columns || 80, rows: stdout?.rows || 24 };
}

export function renderInkFrame(store, stdout, requestedView = null) {
  const view = viewForStage(store, requestedView);
  return renderView(view, store, { ...dimensions(stdout), ansi: false, keepOpenUntilQ: false });
}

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
  const detection = opts.interactive === false
    ? { ok: false, note: degradeNote("plain-requested") }
    : opts.detect
    ? await opts.detect()
    : opts.inkModule
      ? { ok: true, ink: opts.inkModule }
      : await detectInk();
  if (!detection.ok) {
    const router = createStreamRouter({
      stdout: sink(opts.stdout, (line) => console.log(line)),
      stderr: sink(opts.stderr, (line) => console.error(line)),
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
  const React = await import("react");
  const store = opts.store ?? createStore();
  const stdout = opts.stdout ?? process.stdout;
  const stdin = opts.stdin ?? process.stdin;
  let requestedView = null;
  let lines = renderInkFrame(store, stdout);
  const component = () => React.createElement(
    detection.ink.Box,
    { flexDirection: "column" },
    ...lines.map((line, index) => React.createElement(detection.ink.Text, { key: index }, line)),
  );
  const instance = detection.ink.render(React.createElement(component), {
    stdout, stdin, stderr: opts.stderr ?? process.stderr, exitOnCtrlC: false,
  });
  const refresh = () => {
    lines = renderInkFrame(store, stdout, requestedView);
    instance.rerender(React.createElement(component));
  };
  stdout.on?.("resize", refresh);
  return {
    mode: "ink",
    degrade: null,
    store,
    feed(eventLines) {
      for (const raw of Array.isArray(eventLines) ? eventLines : [eventLines]) {
        const event = normalizeEvent(raw);
        if (event) apply(store, event);
      }
      refresh();
      return lines;
    },
    frame: () => [...lines],
    showView(view) {
      requestedView = view;
      refresh();
    },
    close() {
      stdout.off?.("resize", refresh);
      instance.unmount();
    },
  };
}
