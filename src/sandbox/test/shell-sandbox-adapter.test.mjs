import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapEvidenceToToolResult, runShellInSandbox } from '../shell-sandbox-adapter.mjs';
import { createScopedToolExecutor } from '../../terminal/agents.mjs';

test('mapEvidenceToToolResult: pass → success true + stdout', () => {
    const r = mapEvidenceToToolResult({ status: 'pass', exit_code: 0, stdout_tail_16k: 'hello\n', stderr_tail_16k: '' });
    assert.equal(r.success, true);
    assert.equal(r.output, 'hello');
    assert.equal(r.exit_code, 0);
    assert.equal(r._tool, 'shell');
});

test('mapEvidenceToToolResult: pass with empty stdout → (no output)', () => {
    const r = mapEvidenceToToolResult({ status: 'pass', exit_code: 0, stdout_tail_16k: '' });
    assert.equal(r.success, true);
    assert.equal(r.output, '(no output)');
});

test('mapEvidenceToToolResult: fail → success false + exit code', () => {
    const r = mapEvidenceToToolResult({ status: 'fail', exit_code: 7, stdout_tail_16k: 'oops', stderr_tail_16k: 'boom' });
    assert.equal(r.success, false);
    assert.equal(r.exit_code, 7);
    assert.match(r.output, /Exit code: 7/);
    assert.match(r.output, /oops/);
    assert.match(r.output, /boom/);
});

test('mapEvidenceToToolResult: not-run / unsupported → error string', () => {
    for (const status of ['not-run', 'unsupported', undefined]) {
        const r = mapEvidenceToToolResult({ status });
        assert.equal(r.success, false);
        assert.match(r.output, /Sandbox error/);
    }
});

test('runShellInSandbox: routes command through runSandboxCommand and maps result', async () => {
    let received = null;
    const stub = async (opts) => { received = opts; return { status: 'pass', exit_code: 0, stdout_tail_16k: '303030', stderr_tail_16k: '' }; };
    const sandbox = { manager: 'M', composeFile: '/repo/docker-compose.yml', cwd: '/repo', agentId: 'id-1', agentSlug: 'worker' };

    const r = await runShellInSandbox({ command: 'python -c "print(303030)"' }, sandbox, { runSandboxCommand: stub });

    assert.equal(r.success, true);
    assert.equal(r.output, '303030');
    assert.equal(received.command, 'python -c "print(303030)"');
    assert.equal(received.cwd, '/repo');
    assert.equal(received.composeFile, '/repo/docker-compose.yml');
    assert.equal(received.manager, 'M');
    assert.equal(received.agentId, 'id-1');
    assert.equal(received.agentSlug, 'worker');
});

test('runShellInSandbox honors an in-repo cwd and rejects an outside cwd', async () => {
    let received = null;
    const stub = async opts => { received = opts; return { status: 'pass', exit_code: 0, stdout_tail_16k: 'ok', stderr_tail_16k: '' }; };
    const sandbox = { cwd: '/repo', composeFile: '/repo/docker-compose.yml', manager: 'M', agentId: 'a' };
    await runShellInSandbox({ command: 'pwd', cwd: '/repo/a b' }, sandbox, { runSandboxCommand: stub });
    assert.equal(received.command, "cd './a b' && pwd");
    received = null;
    const result = await runShellInSandbox({ command: 'pwd', cwd: '/outside' }, sandbox, { runSandboxCommand: stub });
    assert.equal(result.success, false);
    assert.equal(received, null);
});

test('runShellInSandbox: empty command → error, no call', async () => {
    let called = false;
    const stub = async () => { called = true; return {}; };
    const r = await runShellInSandbox({ command: '   ' }, { cwd: '/x', composeFile: 'c', manager: null }, { runSandboxCommand: stub });
    assert.equal(r.success, false);
    assert.match(r.output, /requires a command/);
    assert.equal(called, false);
});

test('runShellInSandbox: runSandboxCommand throws → sandbox error', async () => {
    const stub = async () => { throw new Error('boom'); };
    const r = await runShellInSandbox({ command: 'echo hi' }, { cwd: '/x', composeFile: 'c', manager: null }, { runSandboxCommand: stub });
    assert.equal(r.success, false);
    assert.match(r.output, /Sandbox error: boom/);
});

test('sandbox worker never falls through to host tools', async () => {
    let hostCalls = 0;
    const base = { execute: async () => { hostCalls += 1; return { success: true }; } };
    const sandbox = { cwd: '/repo', composeFile: '/repo/docker-compose.yml', manager: {} };
    const worker = createScopedToolExecutor(base, { name: 'worker', tools: ['write_file'] }, { sandbox });
    const result = await worker.execute('write_file', { file_path: '/repo/x', content: 'x' });
    assert.equal(result.success, false);
    assert.match(result.output, /sandbox/i);
    const empty = createScopedToolExecutor(base, { name: 'empty', tools: [] }, { sandbox });
    assert.equal((await empty.execute('write_file', {})).success, false);
    assert.equal(hostCalls, 0);
});

test('sandbox worker retains registered A2A delegation as a control-plane call', async () => {
    let called = '';
    const base = { execute: async name => { called = name; return { success: true }; } };
    const scoped = createScopedToolExecutor(base, { name: 'worker', tools: ['RemoteTrigger'] }, { sandbox: {} });
    assert.equal((await scoped.execute('RemoteTrigger', { task: 'ask peer' })).success, true);
    assert.equal(called, 'RemoteTrigger');
});
