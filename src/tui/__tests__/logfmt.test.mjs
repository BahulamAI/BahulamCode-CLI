import { test } from "node:test";
import assert from "node:assert/strict";
import { renderLogfmtLines, renderTeardownLine } from "../render/logfmt.mjs";
import { normalizeEvent } from "../lib/events.mjs";
import { createStore, apply } from "../lib/store.mjs";
import {
  initEvents,
  registryOrchestrator,
  cardWorker,
  sandboxReady,
  msgRequest,
  msgResponse,
  callStart,
  resultPass,
  resultFail,
  runSuccess,
  contractEvent,
  transcriptEvent,
  userEvent,
  depRetry,
  oomDetected,
  sandboxDestroyed,
  fixtureTs,
} from "./fixtures.mjs";

function linesOf(raw) {
  return renderLogfmtLines(normalizeEvent(raw), {});
}

test("zero ansi in every plain template", () => {
  const samples = [
    initEvents()[0],
    registryOrchestrator(),
    cardWorker(),
    sandboxReady(),
    msgRequest("msg-x", "worker-py", 0),
    msgResponse("msg-x", "completed", 5, "s", 0),
    callStart("c1", "msg-x", "ls", 0),
    resultPass("c1", "msg-x", 0),
    resultFail(),
    depRetry(),
    oomDetected(),
    runSuccess(),
    contractEvent(),
    transcriptEvent(),
    userEvent(),
  ];
  for (const sample of samples) {
    for (const line of linesOf(sample)) {
      assert.ok(!line.includes("\u001b"), `ANSI leaked: ${line}`);
    }
  }
});

test("INIT template byte-exact", () => {
  const steps = initEvents();
  assert.deepEqual(linesOf(steps[0]), [`${fixtureTs(100)} [S1] INIT step=1/6 name=probe status=done duration=4120ms detail=\"gateway reachable\"`]);
  assert.deepEqual(linesOf(steps[3]), [`${fixtureTs(130)} [S1] INIT step=4/6 name=registry status=done duration=720ms path=~/.bahulam/factory/agent-registry.json detail=\"2 rows\"`]);
  assert.deepEqual(linesOf(steps[5]), [`${fixtureTs(150)} [S1] INIT step=6/6 name=health status=done duration=540ms detail=\"healthy\" probe_url=http://127.0.0.1:8777 probe_http_status=200 peer_token_issued=true agents_started_count=3 agents_total_count=3`]);
});

test("REG template preserves registry kind byte-exact", () => {
  const out = linesOf(registryOrchestrator());
  assert.deepEqual(out, [`${fixtureTs(200)} [S2] REG id=agt-orb agent=orchestrator kind=orchestrator status=ready transport=A2A JSON-RPC root=standalone access=rw sandbox=none card=http://127.0.0.1:8777/.well-known/agent-card.json host_pid=8123 started_at=${fixtureTs(150)}`]);
});

test("CARD template byte-exact", () => {
  assert.deepEqual(linesOf(cardWorker()), [`${fixtureTs(221)} [S2] CARD agent=worker-py name=\"worker-py\" skills=py,pytest caps=streaming:true,pushNotifications:false url=http://127.0.0.1:24812/.well-known/agent-card.json`]);
});

test("SBX template byte-exact", () => {
  assert.deepEqual(linesOf(sandboxReady()), [`${fixtureTs(230)} [S3] SBX sandbox=snd-9f2a04 agent=worker-py state=ready image=python:3.12-slim cpu=2 mem=512Mi`]);
});

test("A2A request and correlated response lines", () => {
  assert.deepEqual(linesOf(msgRequest("msg-0014", "worker-py", 300)), [`${fixtureTs(300)} [S4] A2A msg=msg-0014 from=orchestrator to=worker-py type=RemoteTrigger op=sandbox-exec status=sent`]);
  assert.deepEqual(linesOf(msgResponse("msg-0014", "completed", 2400, "checks passed", 2600)), [`${fixtureTs(2600)} [S4] A2A msg=msg-0014 status=completed duration=2400ms summary=\"checks passed\"`]);
});

test("EXEC start and result lines", () => {
  assert.deepEqual(linesOf(callStart("call-01", "msg-0014", "python run_checks.py", 350)), [`${fixtureTs(350)} [S5] EXEC call=call-01 parent=msg-0014 agent=worker-py sandbox=snd-9f2a04 phase=start cmd=\"python run_checks.py\" timeout=60000ms`]);
  assert.deepEqual(linesOf(resultPass("call-01", "msg-0014", 2500)), [`${fixtureTs(2500)} [S5] EXEC call=call-01 parent=msg-0014 agent=worker-py sandbox=snd-9f2a04 phase=done status=pass exit=0 duration=1800ms attempt=1 stdout_bytes=1234 stderr_bytes=64`]);
});

test("fail result appends indented stderr tail lines", () => {
  const out = linesOf(resultFail());
  assert.equal(out[0], `${fixtureTs(3100)} [S5] EXEC call=call-02 parent=msg-0015 agent=worker-py sandbox=snd-9f2a04 phase=done status=fail exit=137 duration=950ms attempt=1 stdout_bytes=100 stderr_bytes=5000`);
  assert.ok(out[1].startsWith("  stderr | "));
  assert.equal(out.length, 4);
});

test("DEP line carries attempt N/M", () => {
  const out = linesOf(depRetry());
  assert.equal(out[0], `${fixtureTs(3400)} [S6] DEP call=call-02 parent=msg-0015 phase=retry missing=pandas attempt=2/3 max=3 cmd=\"pip install pandas\" duration=1200ms`);
});

test("OOM line carries bump fields", () => {
  const out = linesOf(oomDetected());
  assert.equal(out[0], `${fixtureTs(3150)} [S7] OOM call=call-02 parent=msg-0015 signal=exit-137 mem_before=512Mi bump_to=1024Mi bump_used=false phase=detected evidence=~/.bahulam/runs/run-7c1e/evidence/oom-call-02.log`);
});

test("RUN line + TASK OUTPUT block + teardown on transition", () => {
  const store = createStore();
  apply(store, normalizeEvent(userEvent()));
  apply(store, normalizeEvent(sandboxReady()));
  apply(store, normalizeEvent(sandboxDestroyed()));
  for (const raw of [msgRequest("m1", "worker-py", 0), msgResponse("m1", "completed", 1, "s", 2), callStart("c1", "m1", "ls", 3), resultPass("c1", "m1", 4)]) {
    apply(store, normalizeEvent(raw));
  }
  const run = normalizeEvent(runSuccess());
  const counts = { msgs: store.messages.size, calls: 1, installs: 0, ooms: 0 };
  const out = renderLogfmtLines(run, { counts });
  assert.equal(out[0], `${fixtureTs(9000)} [S8] RUN id=run-7c1e status=success reason=success exit=0 msgs=1 calls=1 installs=0 ooms=0 storage=in_memory deadline=180000 summary=\"Data checks completed for repo-alpha\"`);
  assert.deepEqual(out.slice(1), ["--- TASK OUTPUT ---", "Data checks completed for repo-alpha", "--- END TASK OUTPUT ---"]);
  apply(store, run);
  const teardown = renderTeardownLine(store);
  assert.ok(teardown != null);
  assert.ok(teardown.includes("sandboxes=1/1 destroyed=clean"));
});

test("USER line byte-exact", () => {
  assert.deepEqual(linesOf(userEvent()), [`${fixtureTs(0)} [S0] USER source=prompt text=\"Run data-checks for repo-alpha\"`]);
});

test("CONTRACT and TRANSCRIPT lines byte-exact", () => {
  const contract = contractEvent();
  assert.equal(linesOf(contract)[0], `${fixtureTs(9100)} [S8] CONTRACT path=.bahulam/runs/run-7c1e/emission-contract.json schema=v1.0 valid=true sha256=8f3c91a4d02b19c8aa66f3e5a71bc0de77af4e10c5ea8811d95d0d51b3a6c2f1 events=38 errors=0`);
  assert.equal(linesOf(transcriptEvent())[0], `${fixtureTs(9200)} [S8] TRANSCRIPT path=.bahulam/runs/run-7c1e/transcript.jsonl events=38 bytes=18841`);
});

test("summary and cmd cap at 120 chars with quote escaping", () => {
  const longCmd = "x".repeat(200);
  const out = linesOf(callStart("c1", "m1", longCmd, 0));
  assert.equal(out.length, 1);
  assert.ok(out[0].length < 300);
  assert.ok(out[0].includes("cmd=\""));
  const quoted = { ...userEvent(), text: "he said \"hi\"\nsecond line" };
  const qout = linesOf(quoted);
  assert.ok(qout[0].includes('text="he said \\"hi\\"'));
  assert.ok(qout[0].includes('\\\\nsecond line"'));
});