import { test } from "node:test";
import assert from "node:assert/strict";
import {
  pickMode,
  viewForStage,
  colorsFor,
  renderPlainStream,
  jsonlSourceSync,
  normalizeEvent,
  createFollowState,
  onUserScroll,
  toggleFollow,
  jumpLatest,
  renderFollowBadge,
  PAUSED,
  FOLLOW,
  createInteractiveApp,
  makeDetectInk,
  degradeNote,
  isTerminalRun,
  retentionUntilQ,
} from "../index.mjs";
import { fullScenario, contractEvent } from "./fixtures.mjs";

test("pickMode: plain when flags set or no TTY", () => {
  assert.equal(pickMode({ flags: { plain: true }, stdoutIsTTY: true }), "plain");
  assert.equal(pickMode({ flags: { noTui: true }, stdoutIsTTY: true }), "plain");
  assert.equal(pickMode({ flags: {}, stdoutIsTTY: false }), "plain");
  assert.equal(pickMode({ flags: {}, stdoutIsTTY: true }), "interactive");
});

test("follow-mode stays [PAUSED] until p/G (TUI-Q2=B)", () => {
  const follow = createFollowState();
  assert.equal(renderFollowBadge(follow), "[FOLLOW]");
  onUserScroll(follow);
  assert.equal(follow.mode, PAUSED);
  assert.equal(renderFollowBadge({ mode: follow.mode }), "[PAUSED]");
  toggleFollow(follow);
  assert.equal(follow.mode, FOLLOW);
  onUserScroll(follow);
  assert.equal(follow.mode, PAUSED);
  jumpLatest(follow);
  assert.equal(follow.mode, FOLLOW);
});

test("viewForStage: V7 after terminal run, V1 during init, V3 during run", () => {
  const partial = renderPlainStream(fullScenario().slice(0, 8), {}).store;
  assert.equal(viewForStage(partial, null), "1");
  const mid = renderPlainStream(fullScenario().slice(8, 15), {}).store;
  assert.equal(viewForStage(mid, null), "3");
  const full = renderPlainStream(fullScenario(), {}).store;
  assert.equal(viewForStage(full, null), "7");
});

test("colorsFor honors NO_COLOR and dumb TERM", () => {
  assert.equal(colorsFor({ env: { NO_COLOR: "1" }, streamIsTTY: true }), false);
  assert.equal(colorsFor({ env: { TERM: "dumb" }, streamIsTTY: true }), false);
  assert.equal(colorsFor({ env: {}, streamIsTTY: false }), false);
  assert.equal(colorsFor({ env: {}, streamIsTTY: true }), true);
});

test("renderPlainStream is deterministic (byte-identical event sequence, AC-15)", () => {
  const events = fullScenario();
  const a = renderPlainStream(events, {}).lines;
  const b = renderPlainStream(events, {}).lines;
  assert.deepEqual(a, b);
});

test("jsonl replay produces the identical byte stream", () => {
  const events = fullScenario();
  const direct = renderPlainStream(events, {}).lines;
  const jsonl = events.map((e) => JSON.stringify(e));
  const replayedEvents = [...jsonlSourceSync(jsonl)];
  const replay = renderPlainStream(replayedEvents, {}).lines;
  assert.equal(direct.length, replay.length);
  assert.deepEqual(direct, replay);
});

test("createInteractiveApp degrades to plain mode when ink is unavailable, with recorded note", async () => {
  const rows = { data: [] };
  const app = await createInteractiveApp({
    detect: async () => ({ ok: false, errorName: "ERR_MODULE_NOT_FOUND", note: degradeNote("ink-unavailable") }),
    stdout: (l) => rows.data.push(`out:${l}`),
    stderr: (l) => rows.data.push(`err:${l}`),
    stateSink: (l) => rows.data.push(`state:${l}`),
    emitContractStdout: false,
  });
  assert.equal(app.mode, "plain");
  assert.equal(app.degrade.recorded, true);
  assert.equal(app.degrade.action, "plain-mode-fallback");
  const first = app.feed(fullScenario().slice(0, 1));
  assert.ok(first.some((l) => l.includes("[S0] PLAIN mode=fallback reason=ink-unavailable")));
  const rest = app.feed(fullScenario().slice(1));
  assert.ok(rest.length > 0);
  assert.ok(rows.data.some((l) => l.startsWith("out:")));
  assert.ok(rows.data.every((l) => !l.includes("\u001b")));
});

test("detectInk (injected loader): reports available when loader resolves", async () => {
  const d = await makeDetectInk(async () => ({ render: () => "stub" }))();
  assert.equal(d.ok, true);
  assert.equal(typeof d.ink.render, "function");
});

test("detectInk (injected loader): reports unavailable with degrade note when loader rejects", async () => {
  const d = await makeDetectInk(async () => {
    const e = new Error("ERR_MODULE_NOT_FOUND");
    e.code = e.name = "ERR_MODULE_NOT_FOUND";
    throw e;
  })();
  assert.equal(d.ok, false);
  assert.equal(d.errorName, "ERR_MODULE_NOT_FOUND");
  assert.ok(d.note?.recorded);
});

test("V7 retention until q only after terminal run (TUI-Q1=B)", () => {
  const store = renderPlainStream(fullScenario().slice(0, 10), {}).store;
  assert.equal(isTerminalRun(store), false);
  assert.equal(retentionUntilQ(store, {}), false);
  const fullStore = renderPlainStream(fullScenario(), {}).store;
  assert.equal(isTerminalRun(fullStore), true);
  assert.equal(retentionUntilQ(fullStore, {}), true);
  assert.equal(retentionUntilQ(fullStore, { keepOpenUntilQ: false }), false);
});

test("contract J payload accepts a full contract document shape", () => {
  const events = fullScenario();
  const enriched = events.map((e) => normalizeEvent(e));
  const contract = enriched.find((e) => e.kind === "J_contract");
  assert.ok(contract);
  assert.equal(contract.schema_valid, true);
  assert.equal(contractEvent().payload_sha256.startsWith("8f3c91a4"), true);
});