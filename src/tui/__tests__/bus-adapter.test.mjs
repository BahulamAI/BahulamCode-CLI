import { test } from "node:test";
import assert from "node:assert/strict";
import { attachBus, normalizeEvent, KIND } from "../lib/events.mjs";

test("attachBus subscribes to cli-core EventBus topics (record + new events)", async (t) => {
  let realBus = null;
  try {
    const mod = await import("../../events/index.mjs");
    realBus = new mod.EventBus();
  } catch {
    realBus = null;
  }
  const bus = realBus ?? {
    listeners: new Map(),
    on(topic, listener) {
      if (!this.listeners.has(topic)) this.listeners.set(topic, new Set());
      this.listeners.get(topic).add(listener);
      return this;
    },
    emit(topic, payload) {
      const set = this.listeners.get(topic);
      if (set) for (const fn of set) fn(payload);
      return !!set;
    },
    off(topic, listener) {
      this.listeners.get(topic)?.delete(listener);
    },
  };
  const seen = [];
  const handle = attachBus(bus, (event) => seen.push(event));
  assert.equal(handle.ok, true);
  bus.emit("record", {
    record: {
      ts: "2026-12-09T10:00:00.000Z",
      kind: "orchestrator",
      id: "agt-orb",
      agent_slug: "orchestrator",
      agent_card_url: "http://127.0.0.1:8777/.well-known/agent-card.json",
    },
  });
  bus.emit("record", { record: { ts: "2026-12-09T10:00:00.010Z", kind: "USER", text: "hi", source: "prompt" } });
  bus.emit("tool-call.output_chunk", { ts: "2026-12-09T10:00:00.020Z", call_id: "c1", stream: "stdout", chunk: "run" });
  assert.equal(seen.length, 3);
  assert.equal(seen[0].kind, KIND.REG);
  assert.equal(seen[0].registry_kind, "orchestrator");
  assert.equal(seen[1].kind, KIND.USER);
  assert.equal(seen[2].kind, KIND.CALL_CHUNK);
  handle.unsubscribe();
}, { skip: false });

test("B_registry_row with semantic kind discriminator normalizes without losing the kind", () => {
  const raw = {
    ts: "2026-12-09T10:00:00.000Z",
    kind: "repository",
    id: "agt-wpy",
    agent_slug: "worker-py",
    agent_card_url: "http://127.0.0.1:24812/.well-known/agent-card.json",
    runtime: "host-process",
    transport: "A2A JSON-RPC",
    root_kind: "repository",
    access: "rw",
    sandbox_id: "snd-9f2a04",
  };
  const normalized = normalizeEvent(raw);
  assert.equal(normalized.kind, KIND.REG);
  assert.equal(normalized.registry_kind, "repository");
  assert.equal(normalized.agent_slug, "worker-py");
});

test("USER_message alias normalizes to USER", () => {
  const normalized = normalizeEvent({ ts: "2026-12-09T10:00:00.000Z", kind: "USER_message", run_id: "r1", text: "hi", source: "prompt" });
  assert.equal(normalized.kind, KIND.USER);
});