/**
 * AC-16 / AC-19 tests for the JetStream transport.
 *
 * These tests exist to be REGISTERED and to report a non-zero count from the default
 * `npm test` run. A file that never executes is worthless — that is the F18/AC-16
 * defect this suite closes. The runner's orphan guard is what keeps it registered.
 *
 * AC-19 is proven here too: the lazy loader must fail with a typed `nats_unavailable`
 * error when the module is genuinely unresolvable, and importing this module must NOT
 * pull `nats` into the process.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE = pathToFileURL(path.join(here, 'nats-transport.mjs')).href;

let failures = 0;
let passes = 0;
const cases = [];

function test(name, fn) {
  cases.push([name, fn]);
}

async function runAll() {
  for (const [name, fn] of cases) {
    try {
      await fn();
      passes += 1;
      console.log(`  ok   ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`  FAIL ${name}: ${error.message}`);
    }
  }
  console.log(`\n  nats-transport: ${passes} passed, ${failures} failed, ${cases.length} total`);
  if (failures > 0) process.exitCode = 1;
}

// Deny a bare specifier at resolution time so the child process genuinely cannot
// resolve `nats`. `NODE_PATH=/nonexistent-node-modules` no longer simulates
// absence once `nats` is installed in the workspace, because ESM resolves bare
// specifiers relative to the importing module's own location rather than to
// NODE_PATH or the child's cwd. Denying the specifier keeps the original intent:
// prove the wiring fails closed with a typed code when the client is missing.
const DENY_NATS_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(
    'import{register}from"node:module";register("data:text/javascript,"+' +
      'encodeURIComponent(`export async function resolve(s,c,n){' +
      'if(s==="nats"||s.startsWith("nats/")){' +
      'const e=new Error("Cannot find package "+s);' +
      'e.code="ERR_MODULE_NOT_FOUND";throw e}return n(s,c)}`));',
  );

// ---------------------------------------------------------------------------
// AC-19 — module is not loaded at import time
// ---------------------------------------------------------------------------
test('importing the transport succeeds even when nats is unresolvable', async () => {
  // Strongest available proof in ESM: run a child with `nats` genuinely
  // unresolvable (denied at resolution) and import the transport. If the module
  // had a top-level `import 'nats'`, this child would fail. It must not.
  const script = `
    import(${JSON.stringify(MODULE)}).then(
      (m) => { console.log(JSON.stringify({ ok: true, exported: Object.keys(m).length })); },
      (e) => { console.log(JSON.stringify({ ok: false, code: e.code, msg: e.message })); }
    );
  `;
  const out = execFileSync(
    process.execPath,
    ['--import', DENY_NATS_HOOK, '--input-type=module', '-e', script],
    {
      encoding: 'utf8',
      cwd: '/tmp',
      env: { ...process.env, NODE_PATH: '/nonexistent-node-modules' },
    },
  );
  const parsed = JSON.parse(out.trim().split('\n').pop());
  assert.equal(parsed.ok, true, `import must succeed without nats: ${parsed.msg ?? ''}`);
  assert.ok(parsed.exported > 0, 'module should export its surface');
});

test('loadNats() fails with a typed nats_unavailable error when unresolvable', async () => {
  // Deny careful resolution so `nats` is genuinely unresolvable for this child.
  const script = `
    import { loadNats } from ${JSON.stringify(MODULE)};
    loadNats().then(
      () => { console.log('UNEXPECTED_SUCCESS'); },
      (e) => { console.log(JSON.stringify({ code: e.code })); }
    );
  `;
  const out = execFileSync(
    process.execPath,
    ['--import', DENY_NATS_HOOK, '--input-type=module', '-e', script],
    {
      encoding: 'utf8',
      env: { ...process.env, NODE_PATH: '/nonexistent-node-modules' },
      cwd: '/tmp',
    },
  );
  const parsed = JSON.parse(out.trim().split('\n').pop());
  assert.equal(parsed.code, 'nats_unavailable', 'must fail closed with a typed code');
});

// ---------------------------------------------------------------------------
// Decision 2 — event_class is fail-closed
// ---------------------------------------------------------------------------
test('rejectUnknownEventClass accepts the two known classes', async () => {
  const { rejectUnknownEventClass } = await import(MODULE);
  assert.equal(rejectUnknownEventClass('dispatch'), 'dispatch');
  assert.equal(rejectUnknownEventClass('result'), 'result');
});

test('rejectUnknownEventClass rejects unknown and non-string values', async () => {
  const { rejectUnknownEventClass } = await import(MODULE);
  for (const bad of ['bogus', '', null, undefined, 1, {}, []]) {
    assert.throws(() => rejectUnknownEventClass(bad), /unknown event_class/);
  }
});

// ---------------------------------------------------------------------------
// Redelivery / quarantine semantics
// ---------------------------------------------------------------------------
test('classifyDelivery redelivers below max_deliver with bounded backoff', async () => {
  const { classifyDelivery, DELIVERY_POLICY } = await import(MODULE);
  const first = classifyDelivery(1);
  assert.equal(first.action, 'redeliver');
  assert.equal(first.delayMs, DELIVERY_POLICY.backoffMs[0]);
  // Backoff is bounded: never exceeds the final step.
  const last = classifyDelivery(DELIVERY_POLICY.maxDeliver - 1);
  assert.ok(last.delayMs <= DELIVERY_POLICY.backoffMs.at(-1));
});

test('classifyDelivery quarantines at max_deliver, on permanent error, and on denial', async () => {
  const { classifyDelivery, DELIVERY_POLICY } = await import(MODULE);
  assert.equal(
    classifyDelivery(DELIVERY_POLICY.maxDeliver).action,
    'quarantine',
    'exhausted deliveries must quarantine, not disappear',
  );
  assert.equal(
    classifyDelivery(1, { error: { permanent: true, reason: 'digest_mismatch' } }).reason,
    'digest_mismatch',
  );
  assert.equal(
    classifyDelivery(1, { authorized: false }).reason,
    'unauthorized',
  );
});

test('quarantine ceiling is a real bound, not a slogan', async () => {
  const { quarantineHasCapacity, QUARANTINE_CEILING } = await import(MODULE);
  assert.equal(typeof QUARANTINE_CEILING, 'number');
  assert.ok(QUARANTINE_CEILING > 0);
  assert.equal(quarantineHasCapacity(QUARANTINE_CEILING - 1), true);
  assert.equal(quarantineHasCapacity(QUARANTINE_CEILING), false);
});

test('delivery policy matches the A15 server-side consumer settings', async () => {
  const { DELIVERY_POLICY } = await import(MODULE);
  assert.equal(DELIVERY_POLICY.ackWaitMs, 30_000, 'ack_wait must be 30s');
  assert.equal(DELIVERY_POLICY.maxDeliver, 5, 'max_deliver must be 5');
  assert.ok(DELIVERY_POLICY.backoffMs.length > 0);
  assert.ok(Math.max(...DELIVERY_POLICY.backoffMs) <= 120_000, 'backoff must be capped');
});

runAll();

// ---------------------------------------------------------------------------
// F-08 — production wiring: transport selection, still lazy (AC-19 preserved)
// ---------------------------------------------------------------------------
test('resolveTransport returns null for local mode (no broker, AC-01/19)', async () => {
  const { resolveTransport } = await import('./transport-select.mjs');
  assert.equal(await resolveTransport({ mode: 'local', transport: 'nats' }), null);
});

test('resolveTransport returns null for managed+http (no broker needed)', async () => {
  const { resolveTransport } = await import('./transport-select.mjs');
  assert.equal(await resolveTransport({ mode: 'managed', transport: 'http' }), null);
});

test('resolveTransport rejects an unknown mode or transport', async () => {
  const { resolveTransport } = await import('./transport-select.mjs');
  await assert.rejects(() => resolveTransport({ mode: 'weird', transport: 'nats' }));
  await assert.rejects(() => resolveTransport({ mode: 'managed', transport: 'carrier-pigeon' }));
  await assert.rejects(() => resolveTransport(null));
});

test('managed+nats fails with typed nats_unavailable when the module is absent', async () => {
  // Same deny-resolution harness used for AC-19: proves the wiring does not paper
  // over a missing broker client.
  const script = `
    import { resolveTransport } from ${JSON.stringify(pathToFileURL(path.join(here, 'transport-select.mjs')).href)};
    resolveTransport({ mode: 'managed', transport: 'nats' }).then(
      () => console.log('UNEXPECTED_SUCCESS'),
      (e) => console.log(JSON.stringify({ code: e.code }))
    );
  `;
  const out = execFileSync(
    process.execPath,
    ['--import', DENY_NATS_HOOK, '--input-type=module', '-e', script],
    {
      encoding: 'utf8',
      cwd: '/tmp',
      env: { ...process.env, NODE_PATH: '/nonexistent-node-modules' },
    },
  );
  const parsed = JSON.parse(out.trim().split('\n').pop());
  assert.equal(parsed.code, 'nats_unavailable');
});

test('isFallbackEligible is true only for ambiguity (AC-09)', async () => {
  const { isFallbackEligible } = await import('./transport-select.mjs');
  assert.equal(isFallbackEligible({ code: 'ambiguous' }), true);
  for (const code of ['auth_denied', 'digest_mismatch', 'nats_unavailable', 'unknown_transport']) {
    assert.equal(isFallbackEligible({ code }), false, `${code} must not be fallback-eligible`);
  }
  assert.equal(isFallbackEligible(null), false);
});
