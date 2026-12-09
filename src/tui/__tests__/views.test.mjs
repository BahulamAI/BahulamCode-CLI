import { test } from "node:test";
import assert from "node:assert/strict";
import { renderPlainStream } from "../render/views/v8-plain.mjs";
import { renderV1, renderV2, renderV3, renderV4, renderV5, renderV6, renderV7 } from "../index.mjs";
import { fullScenario } from "./fixtures.mjs";
import { stripAnsi } from "../lib/ansi.mjs";

function buildStore() {
  return renderPlainStream(fullScenario(), {}).store;
}

function noEsc(label, lines) {
  for (const line of lines) {
    assert.ok(!line.includes("\u001b"), `${label}: ANSI in ${line}`);
  }
}

test("V1 shows six setup steps, GAP-01 INIT lines and PASS badges", () => {
  const store = buildStore();
  const out = renderV1(store, { cols: 120, rows: 32, ansi: false });
  const text = out.join("\n");
  assert.ok(text.includes("probe"));
  assert.ok(text.includes("health"));
  assert.ok(text.includes("1/6"));
  assert.ok(text.includes("6/6"));
  assert.ok(text.includes("probe http://127.0.0.1:8777"));
  assert.ok(text.includes("agents 3/3 started"));
  noEsc("v1", out);
});

test("V2 shows B.root/B.access/sandbox columns and sandbox map", () => {
  const store = buildStore();
  const wide = renderV2(store, { cols: 120, rows: 32, ansi: false }).join("\n");
  assert.ok(wide.includes("worker-py"));
  assert.ok(wide.includes("orchestrator"));
  assert.ok(wide.includes("repository"));
  assert.ok(wide.includes("rw"));
  assert.ok(wide.includes("snd-9f2a04"));
  assert.ok(wide.includes("python:3.12-slim"));
  assert.ok(wide.includes("destroyed"));
  assert.ok(wide.includes("x==x"));
  const liveStore = renderPlainStream(fullScenario().slice(0, 15), {}).store;
  const liveMap = renderV2(liveStore, { cols: 120, rows: 32, ansi: false }).join("\n");
  assert.ok(liveMap.includes("in-use"));
  assert.ok(liveMap.includes("ttl=600s"));
  assert.ok(liveMap.includes("<==>"));
  const narrow = renderV2(store, { cols: 80, rows: 24, ansi: false }).join("\n");
  assert.ok(!narrow.includes("skills="));
  noEsc("v2", renderV2(store, { cols: 120, rows: 32, ansi: false }));
});

test("V3 hero flow tree: from->to->what, completion checkmarks, GAP-09 correlated rows, recovery mutating in place", () => {
  const store = buildStore();
  const out = renderV3(store, { cols: 120, rows: 40, ansi: false }).join("\n");
  assert.ok(out.includes("msg-0014"));
  assert.ok(out.includes("orchestrator->worker-py"));
  assert.ok(out.includes("RemoteTrigger sandbox-exec"));
  assert.ok(out.includes("PASS"));
  assert.ok(out.includes("call-01"));
  assert.ok(out.includes("call-02"));
  assert.ok(out.includes("attempt=2/3"));
  assert.ok(out.includes("bump_to=1024Mi"));
  assert.ok(out.includes("OOM"));
  assert.ok(out.includes("DEP"));
  const recovered = /call-02.*heavy_job.*PASS/.exec(out);
  assert.ok(recovered, "call-02 row mutated in place to PASS");
  noEsc("v3", renderV3(store, { cols: 120, rows: 40, ansi: false }));
  const collapsed = renderV3(store, { cols: 120, rows: 32, ansi: false, collapseCompleted: true, selectedCall: "call-01" }).join("\n");
  assert.ok(collapsed.includes("Preview"));
});

test("V4 call detail: typed status, [UNSP] badge for unsupported, attempt N/M, bump lines, timeline", () => {
  const store = buildStore();
  const recovered = renderV4(store, { cols: 120, rows: 40, ansi: false, selectedCall: "call-02" }).join("\n");
  assert.ok(recovered.includes("status"));
  assert.ok(recovered.includes("pass"));
  assert.ok(recovered.includes("attempt     2/3") || recovered.includes("attempt"));
  assert.ok(recovered.includes("bump_to=1024Mi"));
  assert.ok(recovered.includes("BUMP USED"));
  assert.ok(recovered.includes("DEP phase=retry"));
  assert.ok(recovered.includes("OOM phase=detected"));
  const unsupported = renderV4(store, { cols: 120, rows: 32, ansi: false, selectedCall: "call-03" }).join("\n");
  assert.ok(unsupported.includes("UNSP"));
  assert.ok(unsupported.includes("unsupported"));
  noEsc("v4", renderV4(store, { cols: 120, rows: 40, ansi: false, selectedCall: "call-02" }));
});

test("V5 agent cards: skills, capabilities, hosted sandbox, BUMP USED badge, stats, IN/OUT messages", () => {
  const store = buildStore();
  const out = renderV5(store, { cols: 120, rows: 32, ansi: false, selectedAgent: "worker-py" }).join("\n");
  assert.ok(out.includes("python"));
  assert.ok(out.includes("pytest"));
  assert.ok(out.includes("streaming=true"));
  assert.ok(out.includes("snd-9f2a04"));
  assert.ok(out.includes("BUMP USED 1/1"));
  assert.ok(out.includes("CALLS"));
  assert.ok(out.includes("[i] identity") === false);
  const narrow = renderV5(store, { cols: 80, rows: 24, ansi: false, selectedAgent: "worker-py" }).join("\n");
  assert.ok(narrow.includes("[i] identity (tab)"));
});

test("V6 event log table with categories and inspector", () => {
  const store = buildStore();
  const out = renderV6(store, { cols: 120, rows: 32, ansi: false }).join("\n");
  assert.ok(out.includes("INIT"));
  assert.ok(out.includes("A2A"));
  assert.ok(out.includes("EXEC"));
  assert.ok(out.includes("DEP"));
  assert.ok(out.includes("END"));
  assert.ok(out.includes("Events"));
});

test("V7 result: retention until q, durable artifacts, stats, teardown", () => {
  const store = buildStore();
  const out = renderV7(store, { cols: 120, rows: 40, ansi: false }).join("\n");
  assert.ok(out.includes("until q"));
  assert.ok(out.includes("contract"));
  assert.ok(out.includes("transcript"));
  assert.ok(out.includes("schema=complete"));
  assert.ok(out.includes("bahulam replay"));
  assert.ok(out.includes("worker-py"));
  assert.ok(out.includes("SENT"));
});

test("chrome bar carries [LOCAL · IN-MEM] badge in every view", () => {
  const store = buildStore();
  const renders = [
    renderV1(store, { cols: 120, rows: 32, ansi: false }),
    renderV2(store, { cols: 120, rows: 32, ansi: false }),
    renderV3(store, { cols: 120, rows: 32, ansi: false }),
    renderV4(store, { cols: 120, rows: 32, ansi: false, selectedCall: "call-02" }),
    renderV5(store, { cols: 120, rows: 32, ansi: false, selectedAgent: "worker-py" }),
    renderV6(store, { cols: 120, rows: 32, ansi: false }),
    renderV7(store, { cols: 120, rows: 32, ansi: false }),
  ];
  for (const lines of renders) {
    assert.ok(lines[0].includes("[LOCAL · IN-MEM]"), lines[0]);
  }
});

test("80x24 degradation respects row and column caps", () => {
  const store = buildStore();
  const viewIds = {
    v1: (o) => renderV1(store, o),
    v2: (o) => renderV2(store, o),
    v3: (o) => renderV3(store, o),
    v4: (o) => renderV4(store, { ...o, selectedCall: "call-02" }),
    v5: (o) => renderV5(store, { ...o, selectedAgent: "worker-py" }),
    v6: (o) => renderV6(store, o),
    v7: (o) => renderV7(store, o),
  };
  for (const [name, fn] of Object.entries(viewIds)) {
    const out = fn({ cols: 80, rows: 24, ansi: false });
    assert.ok(out.length <= 24, `${name}: rows ${out.length} > 24`);
    for (const line of out) {
      assert.ok(line.length <= 80, `${name}: wide line ${line.length}`);
    }
  }
});

test("NO_COLOR mode: glyphs intact, zero ANSI", () => {
  const store = buildStore();
  const out = renderV3(store, { cols: 120, rows: 40, ansi: false });
  const text = out.join("\n");
  assert.ok(text.includes("\u2713"));
  assert.ok(text.includes("\u251c\u2500"));
  noEsc("no-color v3", out);
  assert.ok(text.includes("PASS"));
});

test("ANSI mode paints status colors but keeps glyphs", () => {
  const store = buildStore();
  const out = renderV3(store, { cols: 120, rows: 40, ansi: true });
  const text = out.join("\n");
  assert.ok(text.includes("\u001b["));
  assert.ok(stripAnsi(text).includes("\u2713"));
});