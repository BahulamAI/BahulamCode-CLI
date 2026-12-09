import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
    SessionSandboxManager, classifyExecFailure, cliSideEvidence,
    OOM_BUMP_MEMORY_MIB, DEFAULT_SANDBOX_SPEC,
} from '../sandbox-manager.mjs';
import { injectPublisher } from '../bus-bridge.mjs';

const FINAL = envelope => JSON.stringify({
    sandbox_id: envelope.sandboxId, exit_code: envelope.exitCode, status: envelope.status,
    stdout: envelope.stdout ?? 'out', stderr: envelope.stderr ?? '', duration_ms: envelope.durationMs ?? 10,
});

function fakeSpawn(stdoutLines) {
    const records = [];
    const spawnFactory = (cmd, args, options) => {
        records.push(options?.env ?? {});
        const child = new EventEmitter();
        child.stdin = new EventEmitter();
        child.stdin.end = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        child.pid = 99;
        setTimeout(() => {
            for (const line of stdoutLines) child.stdout.emit('data', Buffer.from(line + '\n'));
            child.emit('close', 0);
        }, 5);
        return child;
    };
    return { spawnFactory, records };
}

test('SessionSandboxManager assigns exactly ONE sandbox per agent and reuses it', async () => {
    const collected = [];
    injectPublisher((type, fields) => collected.push({ type, fields }));
    const manager = new SessionSandboxManager({ now: () => 1_700_000_000_000 });
    const { spawnFactory } = fakeSpawn([FINAL({ sandboxId: 'sb-77', exitCode: 0, status: 'passed' })]);
    const first = await manager.exec({ agentId: 'repo-abc', agentSlug: 'worker', composeFile: '/f.yml', archive: Buffer.alloc(0), command: 'ls', spawnFactory });
    assert.equal(first.sandbox_id, 'sb-77');
    assert.equal(manager.size, 1);
    const { spawnFactory: again } = fakeSpawn([FINAL({ sandboxId: 'sb-77', exitCode: 0, status: 'passed' })]);
    const second = await manager.exec({ agentId: 'repo-abc', agentSlug: 'worker', composeFile: '/f.yml', archive: Buffer.alloc(0), command: 'ls', spawnFactory: again });
    assert.equal(second.sandbox_id, 'sb-77');
    assert.equal(manager.size, 1);
    const other = await manager.acquire('repo-xyz');
    assert.equal(manager.size, 2);
    const recordTypes = collected.map(r => r.type);
    assert.ok(recordTypes.includes('tool-call.started'));
    assert.ok(recordTypes.includes('F_result'));
    assert.ok(recordTypes.includes('E_sandbox'));
    const f = collected.find(r => r.type === 'F_result').fields;
    assert.equal(f.status, 'pass');
    assert.equal(f.sandbox_id, 'sb-77');
    assert.equal(f.attempt, 1);
    assert.equal(f.bump_to_memory_mib, null);
    injectPublisher(null);
});

test('typed statuses map passed->pass, failed->fail, error->fail', async () => {
    const manager = new SessionSandboxManager();
    for (const [wrapper, typed] of [['passed', 'pass'], ['failed', 'fail'], ['error', 'fail']]) {
        const { spawnFactory } = fakeSpawn([FINAL({ sandboxId: 's', exitCode: wrapper === 'passed' ? 0 : 1, status: wrapper })]);
        const evidence = await manager.exec({ agentId: 'a', composeFile: '/f.yml', archive: Buffer.alloc(0), command: 'x', spawnFactory });
        assert.equal(evidence.status, typed);
        if (wrapper === 'error') assert.equal(evidence.terminal_reason, 'infra_error');
    }
});

test('one-shot OOM bump edge is recorded as bump_to_memory_mib=1024 without a state machine', async () => {
    const manager = new SessionSandboxManager();
    const { spawnFactory } = fakeSpawn([FINAL({ sandboxId: 's', exitCode: 137, status: 'failed', stderr: 'Killed' })]);
    const evidence = await manager.exec({ agentId: 'a', composeFile: '/f.yml', archive: Buffer.alloc(0), command: 'x', attempt: 2, bumpToMemoryMib: OOM_BUMP_MEMORY_MIB, spawnFactory });
    assert.equal(evidence.bump_to_memory_mib, 1024);
    assert.equal(evidence.attempt, 2);
    assert.equal(evidence.exit_code, 137);
    assert.equal(evidence.status, 'fail');
    assert.equal(manager.snapshot('a').memory_mib, 1024);
    await assert.rejects(
        () => manager.exec({ agentId: 'a', composeFile: '/f.yml', archive: Buffer.alloc(0), command: 'x', bumpToMemoryMib: 513 }),
        /one-shot OOM bump/);
});

test('classification edges: dependency vs oom vs other', () => {
    const dep = classifyExecFailure({ status: 'fail', exit_code: 1, stderr_tail_16k: 'ModuleNotFoundError: No module named requests' });
    assert.equal(dep.kind, 'dependency');
    const oom = classifyExecFailure({ status: 'fail', exit_code: 137, stderr_tail_16k: '' });
    assert.equal(oom.kind, 'oom');
    const oomText = classifyExecFailure({ status: 'fail', exit_code: 1, stderr_tail_16k: 'process Killed' });
    assert.equal(oomText.kind, 'oom');
    const other = classifyExecFailure({ status: 'fail', exit_code: 1, stderr_tail_16k: 'assertion failed' });
    assert.equal(other.kind, 'other');
    assert.equal(classifyExecFailure({ status: 'pass', exit_code: 0 }).kind, 'ok');
    assert.equal(classifyExecFailure({ status: 'not-run' }).kind, 'not-run');
    assert.equal(classifyExecFailure({ status: 'unsupported' }).kind, 'unsupported');
});

test('stop/stopAll destroy assignments and count cleanly (AC-18 counter)', () => {
    const manager = new SessionSandboxManager();
    manager.acquire('a');
    manager.acquire('b');
    assert.equal(manager.size, 2);
    assert.equal(manager.stop('a').destroyed, true);
    assert.equal(manager.stop('a').destroyed, false);
    const outcome = manager.stopAll();
    assert.equal(outcome.assignments, 1);
    assert.equal(manager.size, 0);
});

test('TTL expires stale assignments', () => {
    let tick = 1_000;
    const manager = new SessionSandboxManager({ ttlMs: 50, now: () => tick });
    manager.acquire('stale');
    tick += 100;
    manager.acquire('fresh');
    assert.equal(manager.size, 1);
    const snap = manager.snapshot('fresh');
    assert.ok(snap);
    assert.equal(snap.ttl_seconds, 0);
    assert.equal(snap.image, DEFAULT_SANDBOX_SPEC.image);
});

test('cli-side classifications never round-trip the wrapper', () => {
    const evidence = cliSideEvidence({ status: 'not-run', command: 'x' });
    assert.equal(evidence.sandbox_id, null);
    assert.equal(evidence.exit_code, null);
    assert.throws(() => cliSideEvidence({ status: 'pass' }), /only not-run \/ unsupported/);
});