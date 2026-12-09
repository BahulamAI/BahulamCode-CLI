import { test } from "node:test";
import assert from "node:assert/strict";
import { createStreamRouter } from "../render/purity.mjs";
import { renderPlainStream } from "../render/views/v8-plain.mjs";
import { fullScenario, fixtureTs } from "./fixtures.mjs";

function makeSinks() {
  const stdout = { data: [] };
  const stderr = { data: [] };
  const stateSink = { data: [] };
  const stdoutW = (line) => stdout.data.push(line);
  const stderrW = (line) => stderr.data.push(line);
  const stateW = (line) => stateSink.data.push(line);
  return { stdout, stderr, stateSink, stdoutW, stderrW, stateW };
}

test("default routing: human->stdout, contract->state file, stderr empty", () => {
  const sinks = makeSinks();
  const router = createStreamRouter({ stdout: sinks.stdoutW, stderr: sinks.stderrW, stateSink: sinks.stateW, emitContractStdout: false });
  router.writeHuman("hello world");
  const payload = { contract: true, n: 1 };
  router.writeContract(payload);
  assert.deepEqual(sinks.stdout.data, ["hello world\n"]);
  assert.deepEqual(sinks.stderr.data, []);
  assert.deepEqual(sinks.stateSink.data, [`${JSON.stringify(payload)}\n`]);
  assert.equal(router.contractsWritten(), 1);
});

test("--emit-contract-stdout purity: stdout ONLY the J contract JSON, humans on stderr", () => {
  const sinks = makeSinks();
  const router = createStreamRouter({ stdout: sinks.stdoutW, stderr: sinks.stderrW, stateSink: sinks.stateW, emitContractStdout: true });
  const payload = {
    case_id: "T-A2A-CLI-LOOP-AMEND2",
    schema: "emission-contract/v1.0",
    events: [{ kind: "F_result", status: "pass" }],
  };
  router.writeHuman("[S1] INIT step=1/6 name=probe status=done");
  router.writeHuman("[S4] A2A msg=msg-0014 from=orchestrator to=worker-py status=sent");
  router.writeContract(payload);
  const expected = `${JSON.stringify(payload)}\n`;
  assert.deepEqual(sinks.stdout.data, [expected]);
  assert.equal(sinks.stdout.data.length, 1);
  assert.equal(sinks.stderr.data.length, 2);
  assert.deepEqual(sinks.stateSink.data, []);
});

test("human and contract lines never bleed into each other", () => {
  const sinks = makeSinks();
  const router = createStreamRouter({ stdout: sinks.stdoutW, stderr: sinks.stderrW, stateSink: sinks.stateW, emitContractStdout: true });
  router.writeContract({ j: true });
  router.writeHuman("log line");
  assert.ok(!sinks.stdout.data.some((l) => l.includes("log line")));
  assert.ok(!sinks.stderr.data.some((l) => l.includes('{"j":true}')));
});

test("plain pipeline flush-per-event into emit-contract-stdout router", () => {
  const sinks = makeSinks();
  const router = createStreamRouter({ stdout: sinks.stdoutW, stderr: sinks.stderrW, stateSink: sinks.stateW, emitContractStdout: true });
  const events = fullScenario();
  const flushed = [];
  for (const event of events) {
    const { lines } = renderPlainStream([event], { onBeforeEvent: (e, count) => flushed.push(count) });
    for (const line of lines) router.writeHuman(line);
  }
  assert.equal(router.contractsWritten(), 0);
  assert.ok(sinks.stdout.data.length === 0);
  assert.ok(sinks.stderr.data.length > 0);
  for (const line of sinks.stderr.data) {
    assert.ok(!line.includes("\u001b"));
  }
  assert.equal(flushed.filter((c) => c === 0).length, events.length);
});

test("plain pipeline renders contract line for J record", () => {
  const sinks = makeSinks();
  const router = createStreamRouter({ stdout: sinks.stdoutW, stderr: sinks.stderrW, stateSink: sinks.stateW, emitContractStdout: false });
  const { lines } = renderPlainStream(fullScenario(), {});
  const contractLine = lines.find((l) => l.includes("[S8] CONTRACT"));
  assert.ok(contractLine);
  assert.ok(contractLine.endsWith("events=38 errors=0"));
  for (const line of lines) assert.ok(!line.includes("\u001b"));
  assert.equal(lines.length - lines.filter((l) => l.startsWith(fixtureTs(9200))).length > 0, true);
});