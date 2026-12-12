import { KIND } from "./events.mjs";

export const TIMELINE_CAP = 5000;

export function createStore() {
  return {
    initEvents: [],
    agents: new Map(),
    sandboxes: new Map(),
    calls: new Map(),
    messages: new Map(),
    run: null,
    contract: null,
    transcript: null,
    userMessages: [],
    timeline: [],
    rawChunks: [],
    chunkSeq: 0,
    ui: { followMode: "FOLLOW", scrollPaused: false },
    uidSeq: 0,
    discovery: { repos: [], agents: [], status: "scanning", orchestratorPort: null, complete: false, allHealthy: false, active: false },
  };
}

function bumpStat(store, slug, field) {
  let agent = store.agents.get(slug);
  if (!agent) {
    agent = { slug };
    store.agents.set(slug, agent);
  }
  const stats = agent.stats ?? (agent.stats = { sent: 0, recv: 0, calls: 0, installs: 0, ooms: 0 });
  stats[field] += 1;
}

export function apply(store, event) {
  if (!event || !event.kind) return;
  store.uidSeq += 1;
  const uid = store.uidSeq;
  if (store.timeline.length >= TIMELINE_CAP) store.timeline.shift();
  store.timeline.push({ uid, ...event });

  switch (event.kind) {
    case KIND.INIT:
      store.initEvents.push(event);
      break;
    case KIND.REG: {
      const existing = store.agents.get(event.agent_slug) ?? { slug: event.agent_slug };
      existing.row = event;
      store.agents.set(event.agent_slug, existing);
      break;
    }
    case KIND.CARD: {
      const slug = event.agent_slug ?? event.name;
      const existing = store.agents.get(slug) ?? { slug };
      existing.card = event;
      store.agents.set(slug, existing);
      break;
    }
    case KIND.SBX: {
      const prev = store.sandboxes.get(event.sandbox_id);
      store.sandboxes.set(event.sandbox_id, event);
      const agent = store.agents.get(event.agent_slug);
      if (agent) agent.mostRecentSandbox = event;
      if ((!prev || prev.state !== event.state) && event.state === "destroyed") {
        store.lastTeardown = {
          destroyed: [...store.sandboxes.values()].filter((s) => s.state === "destroyed").length,
          total: store.sandboxes.size,
        };
      }
      break;
    }
    case KIND.CALL_START: {
      const call = store.calls.get(event.call_id) ?? { callId: event.call_id };
      call.start = event;
      call.chunks = call.chunks ?? [];
      store.calls.set(event.call_id, call);
      if (event.agent_slug) bumpStat(store, event.agent_slug, "calls");
      break;
    }
    case KIND.CALL_CHUNK: {
      const call = store.calls.get(event.call_id) ?? { callId: event.call_id };
      call.chunks = call.chunks ?? [];
      call.chunks.push(event);
      store.calls.set(event.call_id, call);
      store.rawChunks.push(event);
      store.chunkSeq += 1;
      break;
    }
    case KIND.DEP_CHUNK: {
      const call = store.calls.get(event.call_id) ?? { callId: event.call_id };
      call.installLines = call.installLines ?? [];
      call.installLines.push(event);
      store.calls.set(event.call_id, call);
      store.rawChunks.push(event);
      store.chunkSeq += 1;
      break;
    }
    case KIND.RESULT: {
      const call = store.calls.get(event.call_id) ?? { callId: event.call_id };
      call.result = event;
      store.calls.set(event.call_id, call);
      break;
    }
    case KIND.DEP: {
      const call = store.calls.get(event.call_id) ?? { callId: event.call_id };
      call.deps = call.deps ?? [];
      call.deps.push(event);
      store.calls.set(event.call_id, call);
      if (event.agent_slug) bumpStat(store, event.agent_slug, "installs");
      break;
    }
    case KIND.OOM: {
      const call = store.calls.get(event.call_id) ?? { callId: event.call_id };
      call.ooms = call.ooms ?? [];
      call.ooms.push(event);
      store.calls.set(event.call_id, call);
      if (event.agent_slug) bumpStat(store, event.agent_slug, "ooms");
      break;
    }
    case KIND.A2A: {
      if (event.response_to_message_id) {
        const responseTo = store.messages.get(event.response_to_message_id);
        if (responseTo) {
          responseTo.response = event;
          responseTo.status = event.status ?? "completed";
          responseTo.durationMs = event.duration_ms ?? null;
          responseTo.summary = event.summary ?? responseTo.summary;
        } else {
          const placeholder = { id: event.response_to_message_id, orphanResponse: event };
          store.messages.set(event.response_to_message_id, placeholder);
        }
      } else if (event.message_id) {
        const existing = store.messages.get(event.message_id) ?? { id: event.message_id };
        existing.request = event;
        store.messages.set(event.message_id, existing);
        if (event.from_agent) bumpStat(store, event.from_agent, "sent");
        if (event.to_agent) bumpStat(store, event.to_agent, "recv");
      }
      break;
    }
    case KIND.RUN:
      store.run = event;
      if (event.worker_slug && Number.isSafeInteger(event.tool_calls) && event.tool_calls > 0) {
        const agent = store.agents.get(event.worker_slug) ?? { slug: event.worker_slug };
        const stats = agent.stats ?? (agent.stats = { sent: 0, recv: 0, calls: 0, installs: 0, ooms: 0 });
        stats.calls += event.tool_calls;
        store.agents.set(event.worker_slug, agent);
      }
      break;
    case KIND.CONTRACT:
      store.contract = event;
      break;
    case KIND.TRANSCRIPT:
      store.transcript = event;
      break;
    case KIND.USER:
      store.userMessages.push(event);
      break;
    case KIND.DISCOVERY_REPO:
      store.discovery.repos.push(event);
      break;
    case KIND.DISCOVERY_AGENT:
    case KIND.DISCOVERY_START: {
      const slug = event.agent_slug ?? event.slug;
      const port = event.port ?? null;
      const existing = store.discovery.agents.find((a) => a.slug === slug && a.port === port);
      if (!existing) {
        store.discovery.agents.push({ slug, port, repo: event.repo ?? null, ok: false });
      }
      break;
    }
    case KIND.DISCOVERY_READY: {
      const slug = event.agent_slug ?? event.slug;
      const port = event.port ?? null;
      const agent = store.discovery.agents.find((a) => a.slug === slug && a.port === port);
      if (agent) agent.ok = event.ok !== false && event.status !== "failed";
      break;
    }
    case KIND.DISCOVERY_DONE:
      store.discovery.complete = true;
      store.discovery.allHealthy = event.all_healthy !== false;
      store.discovery.status = store.discovery.allHealthy ? "ready" : "failed";
      store.discovery.orchestratorPort = event.orchestrator_port ?? store.discovery.orchestratorPort;
      break;
    default:
      break;
  }
}

export function countsSummary(store) {
  const stats = {};
  for (const agent of store.agents.values()) {
    stats[agent.slug] = agent.stats ?? { sent: 0, recv: 0, calls: 0, installs: 0, ooms: 0 };
  }
  let total = { sent: 0, recv: 0, calls: 0, installs: 0, ooms: 0 };
  for (const s of Object.values(stats)) {
    for (const k of Object.keys(total)) total[k] += s[k] ?? 0;
  }
  const results = [...store.calls.values()].map((c) => c.result).filter(Boolean);
  const pass = results.filter((r) => r.status === "pass").length;
  const fail = results.filter((r) => r.status === "fail").length;
  const notRun = results.filter((r) => r.status === "not-run").length;
  const unsupported = results.filter((r) => r.status === "unsupported").length;
  return { stats, total, results: { pass, fail, notRun, unsupported, count: results.length } };
}
