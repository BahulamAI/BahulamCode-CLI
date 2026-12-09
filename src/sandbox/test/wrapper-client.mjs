import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
    runWrapperCommand, parseChunkEnvelope, parseFinalResponseLine,
    WrapperProtocolError, WrapperTimeoutError, WRAPPER_STATUS_VALUES,
} from '../wrapper-client.mjs';

const FINAL = JSON.stringify({ sandbox_id: 'sb-1', exit_code: 0, status: 'passed', stdout: 'out-16k', stderr: '', duration_ms: 42 });

test('parseChunkEnvelope accepts the locked GAP-06 wire envelope', () => {
    const line = JSON.stringify({
        ts: '2026-12-09T00:00:00.000Z', kind: 'output_chunk', channel: 'stdout', run_id: 'r1',
        agent_id: 'a1', tool_call_id: 'c1', seq: 3, payload: 'hello', flush: 'line',
    });
    const env = parseChunkEnvelope(line);
    assert.equal(env.kind, 'output_chunk');
    assert.equal(env.channel, 'stdout');
    assert.equal(env.tool_call_id, 'c1');
    assert.equal(env.seq, 3);
    assert.equal(env.payload, 'hello');
    assert.equal(env.flush, 'line');
    assert.equal(env.truncated, false);
    assert.equal(parseChunkEnvelope('plain tool noise'), null);
    assert.equal(parseChunkEnvelope(JSON.stringify({ kind: 'other' })), null);
    assert.equal(parseChunkEnvelope(JSON.stringify({ kind: 'output_chunk', channel: 'stderr' })), null);
});

test('parseChunkEnvelope caps oversized payloads at 8KiB', () => {
    const big = 'x'.repeat(9000);
    const env = parseChunkEnvelope(JSON.stringify({ kind: 'output_chunk', channel: 'stdout', payload: big }));
    assert.equal(env.payload.length, 8192);
    assert.equal(env.truncated, true);
});

test('parseFinalResponseLine validates the wrapper-response/v1 shape', () => {
    const parsed = parseFinalResponseLine(FINAL);
    assert.equal(parsed.sandbox_id, 'sb-1');
    assert.equal(parsed.exit_code, 0);
    assert.ok(WRAPPER_STATUS_VALUES.includes(parsed.status));
    assert.throws(() => parseFinalResponseLine('not json'), WrapperProtocolError);
    assert.throws(() => parseFinalResponseLine(JSON.stringify({ sandbox_id: 'x' })), WrapperProtocolError);
    assert.throws(() => parseFinalResponseLine(JSON.stringify({ ...JSON.parse(FINAL), status: 'weird' })), WrapperProtocolError);
});

function fakeSpawn({ stdoutLines = [], stderrLines = [], envCapture = {}, exitCode = 0 } = {}) {
    const killed = [];
    const spawnFactory = (cmd, args, options) => {
        envCapture.value = options?.env ?? {};
        assert.equal(cmd, 'docker');
        assert.deepEqual(args.slice(0, 5), ['compose', '-f', '/fake/compose.yml', 'run', '--rm']);
        assert.ok(args.includes('--no-deps'));
        const child = new EventEmitter();
        child.stdin = new EventEmitter();
        child.stdin.end = () => {};
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = sig => { killed.push(sig); };
        child.pid = 4242;
        setTimeout(() => {
            for (const line of stdoutLines) child.stdout.emit('data', Buffer.from(line + '\n'));
            for (const line of stderrLines) child.stderr.emit('data', Buffer.from(line + '\n'));
            child.emit('close', exitCode);
        }, 5);
        return child;
    };
    return { spawnFactory, killed };
}

test('runWrapperCommand consumes chunk lines and buffers only the final JSON line', async () => {
    const envCapture = {};
    const chunk1 = JSON.stringify({ kind: 'output_chunk', channel: 'stdout', run_id: '', agent_id: '', tool_call_id: '', seq: 0, payload: 'chunk-a' });
    const chunk2 = JSON.stringify({ kind: 'output_chunk', channel: 'stderr', run_id: '', agent_id: '', tool_call_id: '', seq: 1, payload: 'chunk-b' });
    const { spawnFactory } = fakeSpawn({ envCapture, stdoutLines: [chunk1, FINAL], stderrLines: ['noise', chunk2] });
    const chunks = [];
    const result = await runWrapperCommand({
        composeFile: '/fake/compose.yml', archive: Buffer.from('gz'), command: 'npm test',
        runContext: { run_id: 'r-1', agent_id: 'repo-x', tool_call_id: 'c-9', attempt: 2 },
        onChunk: c => chunks.push(c),
        spawnFactory,
    });
    assert.equal(result.envelope.sandbox_id, 'sb-1');
    assert.equal(result.envelope.status, 'passed');
    assert.deepEqual(chunks.map(c => c.payload), ['chunk-a', 'chunk-b']);
    assert.deepEqual(chunks.map(c => c.channel), ['stdout', 'stderr']);
    assert.equal(result.stderrNoise.includes('noise'), true);
    const runCtx = JSON.parse(envCapture.value.WORKBENCH_RUN_CONTEXT);
    assert.deepEqual(runCtx, { run_id: 'r-1', agent_id: 'repo-x', tool_call_id: 'c-9', attempt: 2 });
    assert.equal(envCapture.value.PYTHONUNBUFFERED, '1');
});

test('runWrapperCommand rejects on a non-zero wrapper exit code', async () => {
    const { spawnFactory } = fakeSpawn({ stdoutLines: [], exitCode: 1 });
    await assert.rejects(() => runWrapperCommand({ composeFile: '/fake/compose.yml', archive: Buffer.alloc(0), command: 'x', spawnFactory }), /unavailable or setup failed/);
});

test('runWrapperCommand validates the final response protocol', async () => {
    const { spawnFactory } = fakeSpawn({ stdoutLines: [JSON.stringify({ sandbox_id: 'sb', exit_code: 0 })] });
    await assert.rejects(() => runWrapperCommand({ composeFile: '/fake/compose.yml', archive: Buffer.alloc(0), command: 'x', spawnFactory }), WrapperProtocolError);
});