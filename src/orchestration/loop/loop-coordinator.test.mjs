import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createLoopCoordinator } from './loop-coordinator.mjs';
import { createEventHub } from './adapters.mjs';
import { makeEmissionLayer } from './emit-layer.mjs';
import { contract } from './contract-fallback.mjs';
import { createTeardownManager } from './teardown.mjs';

const WRAPPER_PASS = { sandbox_id: 'sbx-1', exit_code: 0, status: 'passed', stdout: 'done', stderr: '', duration_ms: 4 };
const WRAPPER_DEP = { sandbox_id: 'sbx-1', exit_code: 1, status: 'failed', stdout: '', stderr: 'ModuleNotFoundError: No module named numpy', duration_ms: 4 };
const WRAPPER_OOM = { sandbox_id: 'sbx-1', exit_code: 137, status: 'failed', stdout: '', stderr: 'Killed', duration_ms: 4 };

function harness({ sandbox, opts = {}, a2a = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-c-'));
  const hub = createEventHub();
  const collector = createCollector();
  const layer = makeEmissionLayer({ hub, transcript: collector });
  const teardownSpy = { calls: [] };
  const teardown = createTeardownManager({
    termGraceMs: 0,
    killPid: async () => {},
    execCompose: async () => {
      teardownSpy.calls.push('compose-down');
      return { attempted: true, ok: true, exitCode: 0 };
    },
  });
  teardown.registerCompose({ composeFile: '/tmp/nonexistent-workstation/docker-compose.yml' });
  const exits = [];
  const coordinatorPromise = createLoopCoordinator({
    adapters: {
      bus: hub,
      emission: layer,
      transcript: collector,
      contract: { finalize: (args) => contract.write({ runDir: args.runDir, runId: args.runId, events: args.events }) },
      sandbox,
      teardown,
      runsDir: path.join(tmp, 'runs'),
      a2a,
      logger: { warn() {}, info() {}, debug() {} },
      exit: (code, result) => exits.push({ code, result }),
    },
    opts,
  });
  return { coordinatorPromise, tmp, teardownSpy, exits, collector, hub };
}

function createCollector() {
  const lines = [];
  return {
    open() {}, 
    writeLine(event) { lines.push(event); },
    close() {},
    lines,
  };
}

function fakeSandbox({ attempts = ['pass'], calls = null } = {}) {
  const installCalls = [];
  const bumpCalls = [];
  return {
    installCalls,
    bumpCalls,
    execParams: calls ?? [],
    async ensureSandbox() {
      return { sandbox_id: 'sbx-1', agent_id: 'worker-1' };
    },
    async execTask(params) {
      (calls ?? []).push(params);
      const step = attempts.length > 1 ? attempts.shift() : attempts[0];
      if (step === 'pass') return { wrapper_response: WRAPPER_PASS };
      if (step === 'dep') return { wrapper_response: WRAPPER_DEP };
      if (step === 'oom') return { wrapper_response: WRAPPER_OOM };
      if (step === 'infra') return { infra_error: true, exec_error: { message: 'compose gone' } };
      throw new Error(`unknown step ${step}`);
    },
    async installDependencies(params) {
      installCalls.push(params);
      params.onChunk?.('Collecting numpy');
    },
    async bumpMemory(params) {
      bumpCalls.push(params);
    },
    async destroyAll() {
      return { destroyed: 1, total: 1 };
    },
  };
}

test('AC-6/A: successful run emits USER -> started -> F -> I -> K -> J and tears down', async () => {
  const calls = [];
  const sandbox = fakeSandbox({ attempts: ['pass'], calls });
  const { coordinatorPromise, teardownSpy, collector } = harness({ sandbox });
  const coordinator = await coordinatorPromise;
  const result = await coordinator.run({ task: 'echo hi', source: 'arg', projectRoot: '/tmp/proj' });
  assert.equal(result.terminal_reason, 'success');
  assert.equal(result.exit_code, 0);
  const kinds = result.events.map(e => e.kind ?? (e.command !== undefined && e.timeout_ms !== undefined ? 'tool-call.started' : null));
  assert.ok(kinds.includes('USER'));
  assert.ok(kinds.includes('tool-call.started'));
  assert.ok(kinds.includes('F_result'));
  assert.ok(kinds.includes('I_run'));
  assert.ok(kinds.includes('K_transcript'));
  assert.ok(kinds.includes('J_contract'));
  assert.equal(teardownSpy.calls.length, 1);
  assert.equal(result.sandboxes_destroyed.destroyed, 1);
  assert.equal(result.teardown.compose.down, true);
  const user = result.events.find(e => e.kind === 'USER');
  assert.equal(user.text, 'echo hi');
  assert.equal(user.source, 'arg');
  const transcriptLines = collector.lines;
  assert.ok(transcriptLines.length >= 6);
});

test('AC-6: dependency failure installs inside the same sandbox and re-execs; G record shows attempt N/M', async () => {
  const calls = [];
  const sandbox = fakeSandbox({ attempts: ['dep', 'pass'], calls });
  const { coordinatorPromise } = harness({ sandbox });
  const coordinator = await coordinatorPromise;
  const result = await coordinator.run({ task: 'python job.py', source: 'arg', projectRoot: '/tmp/proj' });
  assert.equal(result.terminal_reason, 'success');
  assert.equal(sandbox.installCalls.length, 1);
  assert.equal(sandbox.installCalls[0].sandboxId, 'sbx-1');
  const g = result.events.find(e => e.kind === 'G_dep_recovery');
  assert.ok(g);
  assert.equal(g.max_attempts, 3);
  assert.equal(g.attempt, 1);
  assert.ok(g['dep.install_output_chunk']);
  assert.equal(g['dep.install_output_chunk'].chunk, 'Collecting numpy');
  const fs2 = result.events.filter(e => e.kind === 'F_result');
  assert.equal(fs2.length, 2);
  assert.deepEqual(fs2.map(f => [f.attempt, f.status]), [[1, 'fail'], [2, 'pass']]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].bumpToMemoryMib, null);
});

test('AC-6: attempt budget exhaustion yields capped_retries with G records per attempt', async () => {
  const sandbox = fakeSandbox({ attempts: ['dep', 'dep', 'dep'] });
  const { coordinatorPromise } = harness({ sandbox, opts: { maxAttempts: 2 } });
  const coordinator = await coordinatorPromise;
  const result = await coordinator.run({ task: 'python job.py', source: 'arg', projectRoot: '/tmp/proj' });
  assert.equal(result.terminal_reason, 'capped_retries');
  assert.equal(sandbox.installCalls.length, 2);
  const gs = result.events.filter(e => e.kind === 'G_dep_recovery');
  assert.deepEqual(gs.map(g => g.attempt), [1, 2]);
  const irun = result.events.find(e => e.kind === 'I_run');
  assert.equal(irun.terminal_reason, 'capped_retries');
});

test('AC-7: one-shot OOM bump 512->1024 with H phase transitions, retry on the same sandbox', async () => {
  const calls = [];
  const sandbox = fakeSandbox({ attempts: ['oom', 'pass'], calls });
  const { coordinatorPromise } = harness({ sandbox });
  const coordinator = await coordinatorPromise;
  const result = await coordinator.run({ task: 'train', source: 'stdin', projectRoot: '/tmp/proj' });
  assert.equal(result.terminal_reason, 'success');
  assert.equal(sandbox.bumpCalls.length, 1);
  assert.equal(sandbox.bumpCalls[0].memoryMib, 1024);
  assert.equal(calls[1].bumpToMemoryMib, 1024);
  const hs = result.events.filter(e => e.kind === 'H_oom');
  assert.deepEqual(hs.map(h => h.phase), ['detected', 'bumping', 'retrying', 'recovered']);
  assert.ok(hs.every(h => h.bump_to_memory_mib === 1024));
  const f2 = result.events.filter(e => e.kind === 'F_result')[1];
  assert.equal(f2.bump_to_memory_mib, 1024);
  const user = result.events.find(e => e.kind === 'USER');
  assert.equal(user.source, 'stdin');
});

test('AC-7: second OOM beyond the bump fails fast with full evidence', async () => {
  const sandbox = fakeSandbox({ attempts: ['oom', 'oom'] });
  const { coordinatorPromise, tmp } = harness({ sandbox });
  const coordinator = await coordinatorPromise;
  const result = await coordinator.run({ task: 'train', source: 'arg', projectRoot: '/tmp/proj' });
  assert.equal(result.terminal_reason, 'fail_fast_oom');
  assert.equal(sandbox.bumpCalls.length, 1);
  const hs = result.events.filter(e => e.kind === 'H_oom');
  assert.equal(hs[hs.length - 1].phase, 'fail_fast');
  assert.ok(fs.existsSync(path.join(result.run_dir, 'oom-evidence.json')));
  const evidence = JSON.parse(fs.readFileSync(path.join(result.run_dir, 'oom-evidence.json'), 'utf8'));
  assert.equal(evidence.failed_evidence.exit_code, 137);
});

test('infra errors terminal as infra_error (typed-status error edge)', async () => {
  const sandbox = fakeSandbox({ attempts: ['infra'] });
  const { coordinatorPromise } = harness({ sandbox });
  const coordinator = await coordinatorPromise;
  const result = await coordinator.run({ task: 'x', source: 'arg', projectRoot: '/tmp/proj' });
  assert.equal(result.terminal_reason, 'infra_error');
});

test('not-run classification without a sandbox round-trip still records the run', async () => {
  const sandbox = {
    ensureSandbox: async () => ({ sandbox_id: null, reason: 'agent not registered' }),
    execTask: async () => { throw new Error('never called'); },
    destroyAll: async () => ({ destroyed: 0, total: 0 }),
  };
  const { coordinatorPromise, teardownSpy } = harness({ sandbox });
  const coordinator = await coordinatorPromise;
  const result = await coordinator.run({ task: 'x', source: 'arg', projectRoot: '/tmp/proj' });
  assert.equal(result.terminal_reason, 'success');
  const f = result.events.find(e => e.kind === 'F_result');
  assert.equal(f.status, 'not-run');
  assert.equal(f.sandbox_id, null);
  assert.equal(teardownSpy.calls.length, 1);
});

test('AC-18: first Ctrl+C cancels, destroys sandboxes, emits owner_abort + J contract, exits 130', async () => {
  let releaseExec;
  const gate = new Promise(resolve => { releaseExec = resolve; });
  const sandbox = {
    ensureSandbox: async () => ({ sandbox_id: 'sbx-1' }),
    execTask: async () => {
      await gate;
      return { wrapper_response: WRAPPER_PASS };
    },
    installDependencies: async () => {},
    bumpMemory: async () => {},
    destroyAll: async () => ({ destroyed: 1, total: 1 }),
  };
  const a2a = { cancelInFlightCalls: [], sendTask: async () => ({ message_id: 'm1' }), cancelInFlight: async () => { a2a.cancelInFlightCalls.push(1); } };
  const { coordinatorPromise, exits, teardownSpy } = harness({ sandbox, a2a });
  const coordinator = await coordinatorPromise;
  coordinator.attachSigint({ exitFn: (code, result) => exits.push({ code, terminal: result.terminal_reason }), hardExitFn: (code) => exits.push({ code, hard: true }) });
  const runPromise = coordinator.run({ task: 'long', source: 'arg', projectRoot: '/tmp/proj' });
  await new Promise(resolve => setTimeout(resolve, 30));
  coordinator.sigint().handleSigint();
  releaseExec();
  const result = await runPromise;
  assert.equal(result.terminal_reason, 'owner_abort');
  assert.equal(a2a.cancelInFlightCalls.length, 1);
  assert.equal(teardownSpy.calls.length, 1);
  const irun = result.events.find(e => e.kind === 'I_run');
  assert.equal(irun.terminal_reason, 'owner_abort');
  assert.ok(result.events.some(e => e.kind === 'J_contract'));
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 130);
  assert.equal(result.teardown.compose.down, true);
});

test('AC-18: second press within 2s hard-exits', async () => {
  const sandbox = {
    ensureSandbox: async () => ({ sandbox_id: 'sbx-1' }),
    execTask: async () => new Promise(() => {}),
    destroyAll: async () => ({ destroyed: 1, total: 1 }),
  };
  const { coordinatorPromise, exits } = harness({ sandbox });
  const coordinator = await coordinatorPromise;
  coordinator.attachSigint({ exitFn: (code) => exits.push({ code, graceful: true }), hardExitFn: (code) => exits.push({ code, hard: true }) });
  const controller = coordinator.sigint();
  controller.handleSigint();
  controller.handleSigint();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(exits.length, 2);
  assert.equal(exits[0].hard, true);
  assert.equal(exits[0].code, 1);
  assert.equal(exits[1].code, 130);
});

test('run-level CLI deadline terminates as timeout_cli (cli_deadline_ms)', async () => {
  const sandbox = {
    ensureSandbox: async () => ({ sandbox_id: 'sbx-1' }),
    execTask: async () => new Promise(resolve => setTimeout(() => resolve({ wrapper_response: WRAPPER_PASS }), 150)),
    destroyAll: async () => ({ destroyed: 0, total: 0 }),
  };
  const { coordinatorPromise, teardownSpy } = harness({ sandbox, opts: { cliDeadlineMs: 25 } });
  const coordinator = await coordinatorPromise;
  const result = await coordinator.run({ task: 'slow', source: 'arg', projectRoot: '/tmp/proj' });
  assert.equal(result.terminal_reason, 'timeout_cli');
  assert.equal(teardownSpy.calls.length, 1);
});