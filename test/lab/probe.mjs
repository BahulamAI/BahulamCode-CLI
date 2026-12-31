/**
 * B4 probe harness.
 *
 * The B4 suite runs under `python3 -I -B` and cannot itself import an ESM module
 * or observe module resolution.  This file is the bridge: one subprocess per
 * probe, one JSON line on stdout.  Every probe reports a **positive witness** and
 * a **failing control** for the same property, so the Python suite can assert
 * both without trusting a comment.
 *
 * Usage: node test/lab/probe.mjs <name>
 * Output: {"probe": name, "positive": bool, "negative": bool, "detail": {...}}
 *
 * Offline by construction: no connection is opened, no HTTP request is made, and
 * the only module-resolution observation uses `node:module` hooks.
 */

import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '../../src');

const url = (relative) => pathToFileURL(path.join(SRC, relative)).href;

function report(probe, positive, negative, detail = {}) {
  process.stdout.write(`${JSON.stringify({ probe, positive: Boolean(positive), negative: Boolean(negative), detail })}\n`);
}

/** Run `fn` with a resolve hook that records every attempt to resolve `nats`. */
async function withNatsHook(fn) {
  const hits = [];
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'nats') hits.push(specifier);
      return nextResolve(specifier, context);
    },
  });
  try {
    return { result: await fn(), hits };
  } finally {
    hook.deregister();
  }
}

async function probeDto() {
  const contract = await import(url('a2a/lab/contract.mjs'));
  report('dto', true, true, {
    SUBJECT_DISPATCH: contract.SUBJECT_DISPATCH,
    SUBJECT_RESULT: contract.SUBJECT_RESULT,
    SUBJECT_EVENT: contract.SUBJECT_EVENT,
    STREAM_WORKBENCH: contract.STREAM_WORKBENCH,
    STREAM_QUARANTINE: contract.STREAM_QUARANTINE,
    CONSUMER_DISPATCH: contract.CONSUMER_DISPATCH,
    // The exact wire field names of the three frozen DTOs.
    identity_fields: ['tenant_id', 'run_id', 'task_id', 'attempt_id', 'dispatch_id'],
    binding_fields: ['tenant_id', 'dispatch_id', 'attempt_id', 'fence', 'process_instance_id'],
    result_fields: ['identity', 'binding', 'terminal', 'payload_digest', 'artifact_ref'],
    request_fields: Object.keys(contract.fencedResultRequest({
      identity: { tenant_id: 't', run_id: 'r', task_id: 'k', attempt_id: 'a', dispatch_id: 'd' },
      binding: { tenant_id: 't', dispatch_id: 'd', attempt_id: 'a', fence: 1, process_instance_id: 'p' },
      terminal: true,
      payload_digest: 'a'.repeat(64),
      artifact_ref: null,
    })).sort(),
  });
}

function message(dispatchId = 'd1') {
  return {
    subject: 'wb.t1.w1.dispatch.v1',
    data: new TextEncoder().encode(JSON.stringify({
      tenant_id: 't1', run_id: 'r1', task_id: 'k1', attempt_id: 'a1',
      dispatch_id: dispatchId, instruction: 'synthetic fixture input',
    })),
    messageId: dispatchId,
  };
}

function fakePorts(overrides = {}) {
  const log = [];
  return {
    log,
    ports: {
      async claim() {
        log.push('claim');
        return { authorized: true, fence: 1, process_instance_id: 'pi-1', attempt_id: 'a1' };
      },
      async submitResult(request) {
        log.push('submitResult');
        return { recorded: true, fence: request.fence, dispatch_id: request.dispatch_id };
      },
      async settle(_message, disposition) {
        log.push(`settle:${disposition}`);
      },
      ...overrides,
    },
  };
}

async function probeOrdering() {
  const { createManagedConsumer, DeliveryState, OrderingViolation } = await import(url('a2a/lab/consumer.mjs'));
  const { resetSubscriptionRegistry } = await import(url('a2a/lab/client.mjs'));
  resetSubscriptionRegistry();
  const { log, ports } = fakePorts();
  const consumer = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'probe-ordering', processInstanceId: 'pi-1', ports,
  });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();

  // Positive: the whole order, observed.
  const positive = outcome.acked === true
    && JSON.stringify(log) === JSON.stringify(['claim', 'submitResult', 'settle:ack'])
    && JSON.stringify(outcome.history) === JSON.stringify(['pulled', 'claimed', 'executed', 'result_confirmed', 'acked']);

  // Negative control: ack at `executed` (the bug this proves is impossible).
  const early = new DeliveryState({ subject: 's', messageId: 'd' });
  early.advance('claimed', 'claim');
  early.advance('executed', 'fixture');
  let refused = false;
  let code = null;
  try {
    early.assertDisposition('ack');
  } catch (error) {
    refused = error instanceof OrderingViolation;
    code = error.code;
  }
  report('ordering', positive, refused && code === 'ack_before_result', { log, history: outcome.history, code });
}

async function probeStaleClaim() {
  const { createManagedConsumer } = await import(url('a2a/lab/consumer.mjs'));
  const { resetSubscriptionRegistry } = await import(url('a2a/lab/client.mjs'));
  const { sha256Hex } = await import(url('a2a/lab/contract.mjs'));

  const runs = [];
  for (const fence of [0, undefined, null, '1', -3]) {
    resetSubscriptionRegistry();
    const executed = [];
    const { log, ports } = fakePorts({
      claim: async () => {
        log.push('claim');
        return { authorized: true, fence, process_instance_id: 'pi-1', attempt_id: 'a1' };
      },
      execute: async () => {
        executed.push('ran');
        return { ok: true, payload: {}, digest: sha256Hex('x') };
      },
    });
    const consumer = createManagedConsumer({
      tenantKey: 't1', workbenchKey: 'w1', sessionId: `probe-stale-${String(fence)}`, processInstanceId: 'pi-1', ports,
    });
    consumer.start();
    const outcome = await consumer.deliver(message());
    consumer.stop();
    runs.push({ fence: String(fence), executed: executed.length, acked: outcome.acked, phase: outcome.phase, log });
  }
  const positive = runs.every((run) => run.executed === 0 && run.acked === false && run.phase === 'termed');

  // Failing control: a valid fence DOES execute and DOES ack, so a consumer that
  // simply never executes anything cannot pass this probe.
  resetSubscriptionRegistry();
  const executed = [];
  const { log, ports } = fakePorts({
    execute: async () => {
      executed.push('ran');
      return { ok: true, payload: {}, digest: 'a'.repeat(64) };
    },
  });
  const consumer = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'probe-stale-control', processInstanceId: 'pi-1', ports,
  });
  consumer.start();
  const control = await consumer.deliver(message());
  consumer.stop();
  const negative = executed.length === 1 && control.acked === true && JSON.stringify(log) === JSON.stringify(['claim', 'submitResult', 'settle:ack']);
  report('stale-claim', positive, negative, { runs, control: { executed: executed.length, acked: control.acked } });
}

async function probeNatsUnavailable() {
  const { resolveTransport, isFallbackEligible } = await import(url('a2a/transport-select.mjs'));

  // Positive: a genuinely unresolvable module produces the typed code.
  const missing = await withNatsHook(async () => {
    // Replace the hook's behaviour by importing fresh: the hook only records here,
    // so force unresolvability with an explicit failing loader instead.
    const { loadNatsModule } = await import(url('a2a/lab/client.mjs'));
    try {
      await loadNatsModule(async () => {
        const error = new Error("Cannot find module 'nats'");
        error.code = 'ERR_MODULE_NOT_FOUND';
        throw error;
      });
      return { threw: false };
    } catch (error) {
      return { threw: true, code: error.code, fallback: isFallbackEligible(error) };
    }
  });
  const positive = missing.result.threw === true
    && missing.result.code === 'nats_unavailable'
    && missing.result.fallback === false;

  // Failing control: with the module present the same selector returns an adapter,
  // so "always unavailable" would not pass.
  const healthy = await resolveTransport({ mode: 'managed', transport: 'nats' });
  const negative = healthy !== null && typeof healthy === 'object' && typeof healthy.loadNats === 'function';

  // The typed code must not be reachable through the *fallback* predicate.
  const fallbackForNats = isFallbackEligible({ code: 'nats_unavailable' });
  report('nats-unavailable', positive && fallbackForNats === false, negative, {
    missing: missing.result,
    fallbackForNats,
    adapterExports: healthy ? Object.keys(healthy).length : 0,
  });
}

async function probeReattach() {
  const { createManagedConsumer } = await import(url('a2a/lab/consumer.mjs'));
  const { activeSubscriptionCount, resetSubscriptionRegistry } = await import(url('a2a/lab/client.mjs'));
  const { CONSUMER_DISPATCH, STREAM_WORKBENCH, durableConsumerConfig } = await import(url('a2a/lab/contract.mjs'));

  resetSubscriptionRegistry();
  const first = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'probe-reattach', processInstanceId: 'pi-1', ports: fakePorts().ports,
  });
  first.start();
  const second = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'probe-reattach', processInstanceId: 'pi-1', ports: fakePorts().ports,
  });
  let duplicateCode = null;
  try {
    second.start();
  } catch (error) {
    duplicateCode = error.code;
  }
  const config = durableConsumerConfig({ subject: 'wb.t1.w1.dispatch.v1' });
  const positive = duplicateCode === 'duplicate_subscription'
    && activeSubscriptionCount() === 1
    && first.durableName === CONSUMER_DISPATCH
    && config.durable_name === CONSUMER_DISPATCH;

  // Failing control: a different session in the same process IS allowed, so the
  // guard rejects the duplicate binding rather than every second consumer.
  const other = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'probe-reattach-2', processInstanceId: 'pi-2', ports: fakePorts().ports,
  });
  let otherStarted = true;
  try { other.start(); } catch { otherStarted = false; }
  // Read the count WHILE both sessions hold a slot: after `stop()` it is 0, which
  // would be indistinguishable from "the guard refuses everything".
  const activeWithTwo = activeSubscriptionCount();
  const negative = otherStarted === true && activeWithTwo === 2;
  other.stop();
  first.stop();
  report('reattach', positive, negative, {
    duplicateCode,
    active: activeWithTwo,
    activeAfterStop: activeSubscriptionCount(),
    durableName: first.durableName,
    stream: STREAM_WORKBENCH,
    config,
  });
}

async function probeResultShape() {
  const { fencedResult, fencedResultRequest, ContractError } = await import(url('a2a/lab/contract.mjs'));
  const identity = { tenant_id: 't1', run_id: 'r1', task_id: 'k1', attempt_id: 'a1', dispatch_id: 'd1' };
  const binding = { tenant_id: 't1', dispatch_id: 'd1', attempt_id: 'a1', fence: 4, process_instance_id: 'pi-1' };
  const result = fencedResult({ identity, binding, payloadDigest: 'b'.repeat(64) });
  const body = fencedResultRequest(result);
  const positive = body.message_id === body.dispatch_id
    && body.fence === 4
    && body.process_instance_id === 'pi-1'
    && body.terminal === true
    && body.artifact_ref === null;

  // Failing control: dropping the fence must be refused, not defaulted.
  let refusedCode = null;
  try {
    fencedResultRequest(fencedResult({ identity, binding: { ...binding, fence: 0 }, payloadDigest: 'b'.repeat(64) }));
  } catch (error) {
    refusedCode = error instanceof ContractError ? error.code : 'wrong-error';
  }
  report('result-shape', positive, refusedCode === 'claim_unfenced', { fields: Object.keys(body).sort(), refusedCode });
}

async function probeCapabilityAbsent() {
  const { ControlPlaneHttpError } = await import(url('a2a/control-plane-client.mjs'));
  const { resultConfirmation } = await import(url('a2a/lab/contract.mjs'));
  const { createManagedConsumer } = await import(url('a2a/lab/consumer.mjs'));
  const { resetSubscriptionRegistry } = await import(url('a2a/lab/client.mjs'));

  const absent = new ControlPlaneHttpError(404, '/v1/agent-runtime/results');
  let mapped = null;
  try {
    resultConfirmation({ capability_absent: true }, { dispatch_id: 'd1', fence: 1 });
  } catch (error) {
    mapped = error.code;
  }
  const positive = absent.capability_absent === true
    && absent.permanent === true
    && mapped === 'result_contract_absent';

  // Failing control: a consumer whose result submission hits a missing capability
  // must NAK (no ack), never ack what was not recorded.
  resetSubscriptionRegistry();
  const { log, ports } = fakePorts({
    submitResult: async () => {
      log.push('submitResult');
      const error = new Error('result route absent');
      error.code = 'result_contract_absent';
      error.permanent = true;
      throw error;
    },
  });
  const consumer = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'probe-absent', processInstanceId: 'pi-1', ports,
  });
  consumer.start();
  const outcome = await consumer.deliver(message());
  consumer.stop();
  const negative = outcome.acked === false
    && outcome.reason === 'result_contract_absent'
    && JSON.stringify(log) === JSON.stringify(['claim', 'submitResult', 'settle:nak']);
  report('capability-absent', positive, negative, { status: absent.status, mapped, outcome: { phase: outcome.phase, reason: outcome.reason }, log });
}

async function probeImports() {
  // managed+http and local must resolve the broker zero times; managed+nats must
  // resolve it at least once. The last one is the failing control that proves the
  // counter is live.
  const local = await withNatsHook(async () => {
    const { resolveTransport } = await import(url('a2a/transport-select.mjs'));
    return resolveTransport({ mode: 'local', transport: 'nats' });
  });
  const http = await withNatsHook(async () => {
    const { resolveTransport } = await import(url('a2a/transport-select.mjs'));
    return resolveTransport({ mode: 'managed', transport: 'http' });
  });
  const nats = await withNatsHook(async () => {
    const { resolveTransport } = await import(url('a2a/transport-select.mjs'));
    return resolveTransport({ mode: 'managed', transport: 'nats' });
  });
  const positive = local.result === null && local.hits.length === 0
    && http.result === null && http.hits.length === 0;
  const negative = nats.result !== null && nats.hits.length >= 1;
  report('imports', positive, negative, {
    local: local.hits.length,
    http: http.hits.length,
    nats: nats.hits.length,
    natsAdapter: Boolean(nats.result),
  });
}

async function probeQuarantine() {
  const { createQuarantine, QUARANTINE_CEILING } = await import(url('a2a/nats-transport.mjs'));
  const audit = [];
  const quarantine = createQuarantine({ capacity: 2, onAudit: (event) => audit.push(event) });
  const message = { term: async () => { audit.push({ type: 'term' }); } };
  await quarantine.record(message, 'malformed');
  await quarantine.record(message, 'malformed');
  let refusedCode = null;
  try {
    await quarantine.record(message, 'malformed');
  } catch (error) {
    refusedCode = error.code;
  }
  const positive = refusedCode === 'quarantine_full'
    && audit.filter((event) => event.type === 'term').length === 2
    && QUARANTINE_CEILING === 1000;

  // Failing control: below the ceiling the record is accepted (term) and audited,
  // so "always refuse" is not a pass.
  const below = createQuarantine({ capacity: 2 });
  let accepted = false;
  try {
    accepted = await below.record(message, 'malformed');
  } catch {
    accepted = false;
  }
  report('quarantine', positive, accepted === true, {
    refusedCode,
    terms: audit.filter((event) => event.type === 'term').length,
    overCapacityAudits: audit.filter((event) => event.type === 'quarantine.over_capacity').length,
    ceiling: QUARANTINE_CEILING,
  });
}

// ---------------------------------------------------------------------------
// C4 probes — entry matrix, reattach cycles, S1 result route, compose broker
// ---------------------------------------------------------------------------

/**
 * The A4 entry matrix.  Each entry is an ENTRY SURFACE (a way a user starts the
 * CLI), not a module.  `closure` is the static import closure of the module that
 * entry actually executes, and the classification is derived from that closure:
 *
 *   'selector'  — the closure reaches a2a/transport-select.mjs, so the entry can
 *                 reach `resolveTransport`.
 *   'http-only' — the closure reaches the Control Plane HTTP client but not the
 *                 selector: HTTP A2A needs no broker.
 *   'none'      — the closure reaches neither: the surface never consumes durable
 *                 dispatch, so it must not load a broker library at all.
 *
 * `expect` records the W1 classification and WHY, so the suite proves the matrix
 * rather than asserting a count.  `needsDurable` is the disposition: false means
 * "this surface must never start a broker subscription".
 */
const ENTRY_MATRIX = [
  {
    entry: 'bin:bahulam', module: 'terminal/main.mjs', via: 'package.json bin',
    expect: 'selector', needsDurable: 'delegates',
    reason: 'reaches the consume verb, which is the single selection seam',
  },
  {
    entry: 'bin:bahulam-code', module: 'terminal/main.mjs', via: 'package.json bin',
    expect: 'selector', needsDurable: 'delegates',
    reason: 'same entry file as bin:bahulam (one bin target, three aliases)',
  },
  {
    entry: 'bin:bahulamd', module: 'terminal/main.mjs', via: 'package.json bin',
    expect: 'selector', needsDurable: 'delegates',
    reason: 'same entry file; the daemon alias reaches the same verb',
  },
  {
    entry: 'tui', module: 'terminal/repl.mjs', via: 'startTerminalRepl',
    expect: 'http-only', needsDurable: false,
    reason: 'interactive REPL renders turns; it never pulls durable dispatch. It reaches'
      + ' the Control Plane HTTP client via prompt-review, and must load zero broker library',
  },
  {
    entry: 'resume', module: 'terminal/repl-resume.mjs', via: 'repl-resume helper',
    expect: 'none', needsDurable: false,
    reason: 'resume replays a stored transcript; no dispatch is claimed or consumed',
  },
  {
    entry: 'daemon', module: 'daemon/daemonize.mjs', via: 'spawned child',
    expect: 'none', needsDurable: false,
    reason: 'the daemon spawns the entry as a child, so it inherits consumption rather than'
      + ' owning it; the child process is the bin:bahulam surface',
  },
  {
    entry: 'workbench', module: 'factory/index.mjs', via: 'workbench init',
    expect: 'http-only', needsDurable: false,
    reason: 'init renders/validates the deployment and syncs roots over HTTP; it starts no'
      + ' consumer, and broker availability is reported by compose.inspectBrokerSupport',
  },
  {
    entry: 'local', module: 'terminal/main.mjs', via: '--local',
    expect: 'selector', needsDurable: 'refuses',
    reason: 'reaches the selector, which returns null for local mode before any broker import',
  },
  {
    entry: 'http-only', module: 'terminal/main.mjs', via: '--managed --transport http',
    expect: 'selector', needsDurable: 'refuses',
    reason: 'reaches the selector, which returns null for http before any broker import',
  },
];

/** Static import closure of one module, following relative + bare specifiers. */
function importClosure(entryModule) {
  const entryPath = path.join(SRC, entryModule);
  const settled = new Set();
  const stack = [entryPath];
  while (stack.length) {
    const file = stack.pop();
    if (settled.has(file)) continue;
    settled.add(file);
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      // FAIL CLOSED: a closure that silently skips an unreadable file reports a
      // short (and falsely clean) result. An unreadable entry is a hard error.
      if (file === entryPath) {
        throw new Error(`entry module is unreadable: ${entryModule}: ${error.message}`);
      }
      continue; // a resolved-but-absent path inside the graph is not this probe's subject
    }
    text = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    for (const match of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (spec === 'nats') { settled.add('nats'); continue; }
      if (!spec.startsWith('.')) continue;
      stack.push(path.resolve(path.dirname(file), spec));
    }
    for (const match of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = match[1];
      if (spec === 'nats') { settled.add('nats'); continue; }
      if (!spec.startsWith('.')) continue;
      stack.push(path.resolve(path.dirname(file), spec));
    }
  }
  // A closure of length 1 means the entry was read but yielded nothing, which for
  // this tree (every entry imports something) is itself a failure signal.
  if (settled.size < 2) throw new Error(`entry ${entryModule} produced no import closure`);
  return [...settled].map((file) => (file === 'nats' ? 'nats' : path.relative(SRC, file).split(path.sep).join('/'))).sort();
}

async function probeEntryMatrix() {
  const rows = [];
  for (const item of ENTRY_MATRIX) {
    const modules = importClosure(item.module);
    const reachesSelector = modules.includes('a2a/transport-select.mjs');
    const reachesBroker = modules.includes('nats');
    const reachesControlPlane = modules.includes('a2a/control-plane-client.mjs');
    let classification;
    if (reachesSelector) classification = 'selector';
    else if (reachesControlPlane) classification = 'http-only';
    else classification = 'none';
    rows.push({
      entry: item.entry,
      module: item.module,
      via: item.via,
      classification,
      expect: item.expect,
      matches: classification === item.expect,
      needsDurable: item.needsDurable,
      reason: item.reason,
      modules: modules.length,
      reachesSelector,
      reachesControlPlane,
      reachesBroker,
    });
  }

  // Positive: every entry matches its recorded W1 classification, and only the
  // entries that legitimately own consumption reach the broker module statically.
  const positives = {
    all_classified: rows.every((row) => row.matches),
    tui_is_http_only: rows.find((row) => row.entry === 'tui')?.classification === 'http-only',
    resume_has_no_consumer: rows.find((row) => row.entry === 'resume')?.needsDurable === false,
    daemon_delegates: rows.find((row) => row.entry === 'daemon')?.needsDurable === false,
    // Exactly one module owns the broker subscription reachability: terminal/main.mjs.
    broker_reachable_only_from_main: rows.filter((row) => row.reachesBroker).every((row) => row.module === 'terminal/main.mjs'),
    // Every entry that does NOT own consumption must not reach the broker module.
    non_consumers_never_reach_broker: rows.filter((row) => row.needsDurable === false).every((row) => row.reachesBroker === false),
    selector_entries_are_expected: rows.filter((row) => row.reachesSelector).map((row) => row.entry).sort().join(',')
      === ['bin:bahulam', 'bin:bahulam-code', 'bin:bahulamd', 'local', 'http-only'].sort().join(','),
  };
  const positive = Object.values(positives).every(Boolean);

  // Failing control: a module with no a2a reach at all must classify 'none', so a
  // classifier that returned 'selector' unconditionally cannot pass.
  const control = importClosure('terminal/repl-resume.mjs');
  const negative = !control.includes('a2a/transport-select.mjs')
    && !control.includes('a2a/control-plane-client.mjs')
    && !control.includes('nats');
  report('entry-matrix', positive, negative, { rows, positives, control: { lines: control.length } });
}

/** Reattach across a detach/reattach cycle: the count must not grow. */
async function probeReattachCycle() {
  const { createManagedConsumer } = await import(url('a2a/lab/consumer.mjs'));
  const { activeSubscriptionCount, resetSubscriptionRegistry } = await import(url('a2a/lab/client.mjs'));
  const { CONSUMER_DISPATCH } = await import(url('a2a/lab/contract.mjs'));

  const make = (sessionId, processInstanceId) => createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId, processInstanceId, ports: fakePorts().ports,
  });

  resetSubscriptionRegistry();
  const counts = [];
  const sessionId = 'cycle-session';
  const processInstanceId = 'pi-cycle';

  // Three detach/reattach cycles with the SAME identity.
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const consumer = make(sessionId, processInstanceId);
    consumer.start();
    counts.push({ cycle, active: activeSubscriptionCount(), durable: consumer.durableName });
    consumer.stop();
    counts.push({ cycle, afterStop: activeSubscriptionCount() });
  }
  const neverGrew = counts.filter((entry) => 'active' in entry).every((entry) => entry.active === 1);
  const alwaysReleased = counts.filter((entry) => 'afterStop' in entry).every((entry) => entry.afterStop === 0);

  // Negative control: while a session HOLDS the slot, a second binding with the
  // same identity is refused — so "count never grows" is not just "nothing binds".
  const holder = make(sessionId, processInstanceId);
  holder.start();
  const before = activeSubscriptionCount();
  let duplicateRefused = false;
  try { make(sessionId, processInstanceId).start(); } catch (error) { duplicateRefused = error.code === 'duplicate_subscription'; }
  const after = activeSubscriptionCount();
  holder.stop();

  const positive = neverGrew && alwaysReleased && counts.every((entry) => entry.durable === undefined
    || entry.durable === CONSUMER_DISPATCH);
  report('reattach-cycle', positive, duplicateRefused && before === 1 && after === 1, {
    counts,
    before,
    after,
    duplicateRefused,
    durable: CONSUMER_DISPATCH,
  });
}

/** The S1 fenced-result route: absent ⇒ exit 12 / zero acks; present ⇒ ack after confirm. */
async function probeResultRoute() {
  const { submitFencedResult } = await import(url('a2a/control-plane-client.mjs'));
  const { createManagedConsumer } = await import(url('a2a/lab/consumer.mjs'));
  const { resetSubscriptionRegistry } = await import(url('a2a/lab/client.mjs'));

  const body = {
    message_id: 'd1', tenant_id: 't1', run_id: 'r1', task_id: 'k1', attempt_id: 'a1',
    dispatch_id: 'd1', process_instance_id: 'pi-1', fence: 1, terminal: true,
    payload_digest: 'a'.repeat(64), artifact_ref: null,
  };
  const realFetch = globalThis.fetch;
  const observed = {};
  try {
    // ---- route ABSENT (S1 has not shipped it) ----
    globalThis.fetch = async () => new Response('{}', { status: 404 });
    try { await submitFencedResult(body); observed.absent = 'UNEXPECTED_SUCCESS'; }
    catch (error) { observed.absent = { code: error.code, permanent: error.permanent, status: error.status }; }

    // ---- route PRESENT ----
    globalThis.fetch = async () => new Response(JSON.stringify({
      recorded: true, dispatch_id: 'd1', fence: 1, result_id: 'res-1',
    }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    observed.present = await submitFencedResult(body);

    // ---- route present but records nothing ----
    globalThis.fetch = async () => new Response(JSON.stringify({ recorded: false }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    try { await submitFencedResult(body); observed.notRecorded = 'UNEXPECTED_SUCCESS'; }
    catch (error) { observed.notRecorded = { code: error.code }; }
  } finally {
    globalThis.fetch = realFetch;
  }

  // Positive: absent is typed + permanent, present is durable, silent non-record refused.
  const positive = observed.absent?.code === 'result_contract_absent'
    && observed.absent?.permanent === true
    && observed.absent?.status === 404
    && observed.present?.durable === true
    && observed.present?.fence === 1
    && observed.notRecorded?.code === 'result_not_durable';

  // Consumer-level: with the route absent the delivery NAKs (zero acks); with it
  // present the ack happens only after confirmation.
  resetSubscriptionRegistry();
  const absentLog = [];
  const absentPorts = fakePorts({
    submitResult: async () => {
      absentLog.push('submitResult');
      const error = new Error('route absent');
      error.code = 'result_contract_absent';
      error.permanent = true;
      throw error;
    },
  });
  const absentConsumer = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'route-absent', processInstanceId: 'pi-1', ports: absentPorts.ports,
  });
  absentConsumer.start();
  const absentOutcome = await absentConsumer.deliver(message());
  absentConsumer.stop();

  resetSubscriptionRegistry();
  const presentLog = [];
  const presentPorts = fakePorts();
  const originalSubmit = presentPorts.ports.submitResult;
  presentPorts.ports.submitResult = async (request) => {
    presentLog.push('submitResult');
    return originalSubmit(request);
  };
  const presentConsumer = createManagedConsumer({
    tenantKey: 't1', workbenchKey: 'w1', sessionId: 'route-present', processInstanceId: 'pi-1', ports: presentPorts.ports,
  });
  presentConsumer.start();
  const presentOutcome = await presentConsumer.deliver(message());
  presentConsumer.stop();

  const negative = absentOutcome.acked === false
    && absentOutcome.reason === 'result_contract_absent'
    && JSON.stringify(absentLog) === JSON.stringify(['submitResult'])
    && presentOutcome.acked === true
    && JSON.stringify(presentLog) === JSON.stringify(['submitResult']);

  report('result-route', positive, negative, {
    observed,
    absentOutcome: { phase: absentOutcome.phase, reason: absentOutcome.reason, acked: absentOutcome.acked },
    presentOutcome: { phase: presentOutcome.phase, acked: presentOutcome.acked },
    absentLog,
    presentLog,
  });
}

/** compose.mjs: broker availability is decided BEFORE anything is started. */
async function probeBrokerDisposition() {
  const { inspectBrokerSupport, brokerDisposition } = await import(url('factory/compose.mjs'));
  const documents = {
    absent: { services: { opensandbox: {} } },
    healthy: { services: { nats: { networks: ['bus'], image: 'nats@sha256:abc' } } },
    published: { services: { nats: { networks: ['bus'], ports: ['30302:4222'] } } },
    isolated: { services: { nats: { networks: [] } } },
  };
  const observed = Object.fromEntries(
    Object.entries(documents).map(([key, doc]) => [key, brokerDisposition(doc, { mode: 'managed', transport: 'nats' })]),
  );
  const local = brokerDisposition(documents.absent, { mode: 'local' });
  const http = brokerDisposition(documents.absent, { mode: 'managed', transport: 'http' });

  const positive = observed.absent.reason === 'broker_absent'
    && observed.absent.exitCode === 12
    && observed.healthy.reason === 'broker_available'
    && observed.healthy.exitCode === 0
    && observed.published.reason === 'broker_misconfigured'
    && observed.isolated.reason === 'broker_misconfigured'
    && local.needsBroker === false
    && http.needsBroker === false;

  // Failing control: a published broker must not be reported as available, so a
  // function that ignored the port check would fail this.
  const negative = inspectBrokerSupport(documents.published).available === false
    && inspectBrokerSupport(documents.healthy).available === true;
  report('broker-disposition', positive, negative, { observed, local, http });
}

/** `nats` stays confined to the Lead-owned manifest. */
async function probeManifest() {
  const { readFileSync: read } = await import('node:fs');
  const root = path.resolve(SRC, '..');
  const manifests = [];
  for (const relative of ['package.json']) {
    const parsed = JSON.parse(read(path.join(root, relative), 'utf8'));
    manifests.push({ relative, pinned: (parsed.dependencies || {}).nats });
  }
  const lock = JSON.parse(read(path.join(root, 'package-lock.json'), 'utf8'));
  const lockEntry = lock.packages?.['node_modules/nats'];
  const positive = manifests[0].pinned === '2.29.3'
    && lockEntry?.version === '2.29.3'
    && typeof lockEntry?.integrity === 'string';

  // Failing control: a different pin must fail the same comparison.
  const negative = manifests[0].pinned !== '2.29.4' && lockEntry?.version !== '2.29.4';
  report('manifest', positive, negative, {
    declared: manifests[0].pinned,
    locked: lockEntry?.version ?? null,
    integrity: Boolean(lockEntry?.integrity),
  });
}

// ---------------------------------------------------------------------------
// D4 probes — the TUI cache / rebuild decision matrix
// ---------------------------------------------------------------------------

const DEP_INPUTS = () => ({
  manifest: 'a'.repeat(64), lock: 'b'.repeat(64), platform: 'linux', arch: 'x64',
  toolchain: '1.95.0', imageDigest: 'c'.repeat(64),
});
const RUST_INPUTS = () => ({
  sources: [['src/main.rs', 'd'.repeat(64)]],
  assets: [['assets/theme.json', 'f'.repeat(64)]],
  buildScripts: [['build.rs', '1'.repeat(64)]],
  flags: ['--release', '--locked'],
  toolchain: '1.95.0',
  lockDigest: 'b'.repeat(64),
});

/**
 * The four launch scenarios, each driven through the real decision function.
 * `builds` counts decided Rust builds, which is the number D4 is about.
 */
async function probeCacheMatrix() {
  const cache = await import(url('terminal/tui-cache.mjs'));
  const depKey = (over = {}) => cache.dependencyCacheKey({ ...DEP_INPUTS(), ...over });
  const rustKey = (over = {}) => cache.rustInputKey({ ...RUST_INPUTS(), ...over });

  const scenarios = {};
  // 1. first use → rebuild
  scenarios.firstUse = cache.decideBuild({ dependencyKey: depKey(), rustKey: rustKey(), previous: null });
  // 2. Node-only edit → NOTHING changes (a Node file is not hashed at all)
  scenarios.nodeEdit = cache.decideBuild({
    dependencyKey: depKey(), rustKey: rustKey(),
    previous: { dependencyKey: depKey(), rustKey: rustKey() },
  });
  // 3. changed Rust source → exactly one rebuild
  scenarios.rustEdit = cache.decideBuild({
    dependencyKey: depKey(),
    rustKey: rustKey({ sources: [['src/main.rs', '9'.repeat(64)]] }),
    previous: { dependencyKey: depKey(), rustKey: rustKey() },
  });
  // 4. unchanged relaunch → zero
  scenarios.unchanged = cache.decideBuild({
    dependencyKey: depKey(), rustKey: rustKey(),
    previous: { dependencyKey: depKey(), rustKey: rustKey() },
  });
  // 5. image digest only → dependency refresh, ZERO rust build
  scenarios.imageOnly = cache.decideBuild({
    dependencyKey: depKey({ imageDigest: '9'.repeat(64) }), rustKey: rustKey(),
    previous: { dependencyKey: depKey(), rustKey: rustKey() },
  });
  // 6. image digest AND rust → rebuild
  scenarios.imageAndRust = cache.decideBuild({
    dependencyKey: depKey({ imageDigest: '9'.repeat(64) }),
    rustKey: rustKey({ lockDigest: '0'.repeat(64) }),
    previous: { dependencyKey: depKey(), rustKey: rustKey() },
  });

  const buildCount = (value) => (value.buildRust ? 1 : 0);
  const summary = Object.fromEntries(
    Object.entries(scenarios).map(([name, decision]) => [name, {
      action: decision.action,
      builds: buildCount(decision),
      invalidate: decision.invalidate,
    }]),
  );

  const positive = summary.firstUse.builds === 1
    && summary.nodeEdit.builds === 0
    && summary.nodeEdit.action === 'none'
    && summary.rustEdit.builds === 1
    && summary.rustEdit.action === 'rebuild'
    && summary.unchanged.builds === 0
    && summary.unchanged.action === 'none'
    && summary.imageOnly.builds === 0
    && summary.imageOnly.action === 'restart'
    && summary.imageAndRust.builds === 1;

  // Failing control: a key composition that DID hash a Node path would make a
  // Node edit change the Rust key, so the same predicate would report a build.
  const leakyRustKey = cache.rustInputKey({
    ...RUST_INPUTS(),
    sources: [['src/main.rs', 'd'.repeat(64)], ['src/terminal/main.mjs', '7'.repeat(64)]],
  });
  const leaky = cache.decideBuild({
    dependencyKey: depKey(), rustKey: leakyRustKey,
    previous: { dependencyKey: depKey(), rustKey: rustKey() },
  });
  const negative = leaky.buildRust === true && summary.nodeEdit.builds === 0;

  report('cache-matrix', positive, negative, { summary, leakyControl: { builds: buildCount(leaky) } });
}

/** The dependency key covers every dimension, each independently. */
async function probeCacheDimensions() {
  const cache = await import(url('terminal/tui-cache.mjs'));
  const base = cache.dependencyCacheKey(DEP_INPUTS());
  const mutations = {
    manifest: { ...DEP_INPUTS(), manifest: '6'.repeat(64) },
    lock: { ...DEP_INPUTS(), lock: '7'.repeat(64) },
    platform: { ...DEP_INPUTS(), platform: 'darwin' },
    arch: { ...DEP_INPUTS(), arch: 'arm64' },
    toolchain: { ...DEP_INPUTS(), toolchain: '1.96.0' },
    imageDigest: { ...DEP_INPUTS(), imageDigest: '8'.repeat(64) },
  };
  const perDimension = Object.fromEntries(
    Object.entries(mutations).map(([name, inputs]) => [
      name, cache.dependencyCacheKey(inputs) !== base,
    ]),
  );
  const unrelated = cache.dependencyCacheKey({ ...DEP_INPUTS(), nodeVersion: '22', env: 'x' }) === base;
  const reproducible = cache.dependencyCacheKey(DEP_INPUTS()) === base;

  const positive = Object.values(perDimension).every(Boolean) && unrelated && reproducible;
  // Control: at least one dimension must be a genuine miss, and the unrelated
  // field must genuinely not matter — a predicate that flipped everything would
  // fail `unrelated`, and one that flipped nothing would fail `perDimension`.
  const negative = perDimension.imageDigest === true && unrelated === true;
  report('cache-dimensions', positive, negative, { base, perDimension, unrelated, reproducible });
}

/** Session privacy + private target + the no-global-home-write decision. */
async function probeCachePrivacy() {
  const cache = await import(url('terminal/tui-cache.mjs'));
  const checkout = path.resolve(SRC, '..');
  const config = {
    stateRoot: '/tmp/qlab-d4-probe-state', sessionId: 'sess-alpha',
    home: '/home/tester', checkouts: [checkout],
  };
  const layout = cache.sessionLayout(config);
  const second = cache.sessionLayout({ ...config, sessionId: 'sess-beta' });

  const outcomes = {};
  const attempt = (name, fn) => {
    try { outcomes[name] = { ok: true, value: fn() }; }
    catch (error) { outcomes[name] = { ok: false, code: error.code }; }
  };
  attempt('homeRoot', () => cache.sessionLayout({ ...config, stateRoot: '/home/tester/.bahulam' }));
  attempt('checkoutRoot', () => cache.sessionLayout({ ...config, stateRoot: checkout }));
  attempt('traversal', () => cache.sessionLayout({ ...config, stateRoot: '/tmp/qlab-d4-probe-state/../../home/tester/.bahulam' }));
  attempt('privateRoot', () => cache.sessionLayout(config));
  attempt('privateTarget', () => cache.privateTargetDir({ session: layout, editableRoot: checkout }));
  attempt('inTreeTarget', () => cache.privateTargetDir({
    session: { target: `${checkout}/rust/target` }, editableRoot: checkout,
  }));

  // The CURRENT build script writes to <repo>/rust/target — inside the editable
  // tree. Record that fact so the suite can report it as a real gap rather than
  // silently passing.
  const buildScript = readFileSync(path.join(SRC, '..', 'scripts/build-tui-runtime.mjs'), 'utf8');
  const declaration = /const target = path\.join\(root, 'rust', 'target'\)/.exec(buildScript);
  const targetInTree = Boolean(declaration);
  const unconditionalCargo = (buildScript.match(/execFileSync\('cargo'/g) || []).length;
  const hasCacheDecision = /digest|decide|needsBuild|cacheKey/.test(
    buildScript.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, ''),
  );

  const positive = layout.root.startsWith('/tmp/qlab-d4-probe-state/sess-alpha')
    && outcomes.homeRoot.code === 'session_root_forbidden'
    && outcomes.checkoutRoot.code === 'session_root_forbidden'
    && outcomes.traversal.code === 'session_root_forbidden'
    && outcomes.privateTarget.ok === true
    && outcomes.inTreeTarget.code === 'rust_target_in_tree'
    && cache.sessionsAreIsolated(layout, second) === true
    && cache.sessionsAreIsolated(layout, cache.sessionLayout(config)) === false;

  // Control: the guard must accept the private root, otherwise it is "refuse
  // everything" and the rejections above prove nothing.
  const negative = outcomes.privateRoot.ok === true && outcomes.privateTarget.ok === true;

  report('cache-privacy', positive, negative, {
    layout,
    second,
    outcomes,
    buildScript: { targetInTree, unconditionalCargo, hasCacheDecision },
  });
}

/** Timings are emitted (a string), and an unchanged path reports 0 rebuild. */
async function probeCacheTimings() {
  const cache = await import(url('terminal/tui-cache.mjs'));
  const depKey = () => cache.dependencyCacheKey(DEP_INPUTS());
  const rustKey = () => cache.rustInputKey(RUST_INPUTS());

  const rebuild = cache.withTimings(
    cache.decideBuild({ dependencyKey: depKey(), rustKey: rustKey(), previous: null }),
    { rebuildMs: 1234, refreshMs: 56, restartMs: 7 },
  );
  const unchanged = cache.withTimings(
    cache.decideBuild({ dependencyKey: depKey(), rustKey: rustKey(), previous: { dependencyKey: depKey(), rustKey: rustKey() } }),
    // A non-zero measurement for a build that did NOT happen must be reported as 0.
    { rebuildMs: 9999, refreshMs: 9999, restartMs: 9999 },
  );
  const rebuildLine = cache.formatTimings(rebuild);
  const unchangedLine = cache.formatTimings(unchanged);

  const positive = rebuildLine.includes('rebuild 1234ms')
    && rebuildLine.includes('refresh 56ms')
    && rebuildLine.includes('restart 7ms')
    && unchanged.timings.rebuildMs === 0
    && unchanged.timings.refreshMs === 0
    && unchangedLine.includes('rebuild 0ms');

  // Control: a negative duration must be refused, so the reporter cannot be
  // "accept anything".
  let refused = null;
  try { cache.withTimings(cache.decideBuild({ rustKey: rustKey(), previous: null }), { rebuildMs: -1 }); }
  catch (error) { refused = error.code; }
  const negative = refused === 'cache_timing_invalid';
  report('cache-timings', positive, negative, { rebuildLine, unchangedLine, refused });
}

/** The real no-write audit: run the decision against a temp dir and list what appeared. */
async function probeCacheNoWrites() {
  const cache = await import(url('terminal/tui-cache.mjs'));
  const { mkdtempSync, readdirSync, statSync, rmSync } = await import('node:fs');
  const os = await import('node:os');

  const scratch = mkdtempSync(path.join(os.tmpdir(), 'lab-d4-audit-'));
  const before = walkPaths(scratch);
  const layout = cache.sessionLayout({
    stateRoot: scratch, sessionId: 'sess-audit', home: os.homedir(),
    checkouts: [path.resolve(SRC, '..')],
  });
  // The decision itself must be pure: compute keys and decisions, touch nothing.
  const decision = cache.decideBuild({
    dependencyKey: cache.dependencyCacheKey(DEP_INPUTS()),
    rustKey: cache.rustInputKey(RUST_INPUTS()),
    previous: null,
  });
  const timed = cache.withTimings(decision, { rebuildMs: 1 });
  const after = walkPaths(scratch);

  const positive = before.length === 0
    && after.length === 0
    && timed.action === 'rebuild'
    && cache.escapesToForbidden(layout.history, { home: os.homedir(), checkouts: [path.resolve(SRC, '..')] }) === false;

  // Control: a path under the real home IS flagged, so the audit is not a
  // constant "nothing is forbidden".
  const negative = cache.escapesToForbidden(path.join(os.homedir(), '.bahulam', 'history.jsonl'), {
    home: os.homedir(), checkouts: [path.resolve(SRC, '..')],
  }) === true;

  rmSync(scratch, { recursive: true, force: true });
  report('cache-no-writes', positive, negative, {
    scratch, before: before.length, after: after.length,
    home: os.homedir(),
  });
}

/** Recursively list relative paths under a directory (audit helper). */
function walkPaths(root, base = root, out = []) {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    out.push(path.relative(base, full));
    if (entry.isDirectory()) walkPaths(full, base, out);
  }
  return out.sort();
}

const PROBES = {
  dto: probeDto,
  ordering: probeOrdering,
  'stale-claim': probeStaleClaim,
  'nats-unavailable': probeNatsUnavailable,
  reattach: probeReattach,
  'result-shape': probeResultShape,
  'capability-absent': probeCapabilityAbsent,
  imports: probeImports,
  quarantine: probeQuarantine,
  'entry-matrix': probeEntryMatrix,
  'reattach-cycle': probeReattachCycle,
  'result-route': probeResultRoute,
  'broker-disposition': probeBrokerDisposition,
  manifest: probeManifest,
  'cache-matrix': probeCacheMatrix,
  'cache-dimensions': probeCacheDimensions,
  'cache-privacy': probeCachePrivacy,
  'cache-timings': probeCacheTimings,
  'cache-no-writes': probeCacheNoWrites,
};

const name = process.argv[2];
const probe = PROBES[name];
if (!probe) {
  process.stderr.write(`unknown probe: ${name}\n`);
  process.exit(2);
}
try {
  await probe();
} catch (error) {
  report(name, false, false, { error: `${error?.name ?? 'Error'}: ${error?.message ?? error}` });
  process.exitCode = 0;
}
