import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { PersistentWrapperSession } from '../wrapper-client.mjs';
import { SessionSandboxManager } from '../sandbox-manager.mjs';

function makeChild({ ready = true } = {}) {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    if (ready) setImmediate(() => child.stdout.write('{"kind":"wrapper_ready","sandbox_id":"test"}\n'));
    return child;
}

function drain(p) {
    const chunks = [];
    p.on('data', c => chunks.push(c));
    return chunks;
}

test('start() frames the archive (4-byte BE length + payload) and spawns --serve', async () => {
    const archive = Buffer.from('hello-world-archive');
    const child = makeChild();
    const stdinChunks = drain(child.stdin);
    const calls = [];
    const spawnFactory = (cmd, args) => { calls.push({ cmd, args }); return child; };

    const session = new PersistentWrapperSession({ composeFile: '/tmp/dc.yml', archive, spawnFactory });
    await session.start();

    const written = Buffer.concat(stdinChunks);
    assert.equal(written.readUInt32BE(0), archive.length, 'length prefix');
    assert.equal(written.subarray(4).toString(), 'hello-world-archive', 'archive payload');
    assert.equal(calls[0].cmd, 'docker');
    assert.ok(calls[0].args.includes('--serve'), 'spawns with --serve');
    session.close();
});

test('start() tolerates a null spawnFactory (manager passes spawnFactory ?? null)', async () => {
    // Does not throw: the constructor falls back to the real `spawn` when null.
    const session = new PersistentWrapperSession({
        composeFile: '/tmp/dc.yml',
        archive: Buffer.from('x'),
        spawnFactory: null,
    });
    assert.equal(typeof session.spawnFactory, 'function');
});

test('start rejects when an older wrapper closes before ready', async () => {
    const child = makeChild({ ready: false });
    const session = new PersistentWrapperSession({ composeFile: '/tmp/dc.yml', archive: Buffer.from('x'), spawnFactory: () => child });
    const pending = session.start();
    setImmediate(() => child.emit('close', 2));
    await assert.rejects(pending, /unavailable/);
});

test('manager falls back once when persistent startup is unavailable', async () => {
    let spawned = 0;
    const spawnFactory = () => {
        spawned += 1;
        const child = makeChild({ ready: false });
        if (spawned === 1) setImmediate(() => child.emit('close', 2));
        else child.stdin.once('finish', () => setImmediate(() => {
            child.stdout.write(JSON.stringify({
                sandbox_id: 'one-shot', exit_code: 0, status: 'passed',
                stdout: 'ok', stderr: '', duration_ms: 1,
            }) + '\n');
            child.emit('close', 0);
        }));
        return child;
    };
    const manager = new SessionSandboxManager({ persistent: true, spawnFactory });
    try {
        const result = await manager.exec({
            agentId: 'one', agentSlug: 'worker', composeFile: '/tmp/dc.yml',
            archive: Buffer.from('x'), command: 'echo ok', spawnFactory,
        });
        assert.equal(result.sandbox_id, 'one-shot');
        assert.equal(spawned, 2);
    } finally { manager.stopAll(); }
});

test('exec() writes a JSON command record and resolves on the final response', async () => {
    const child = makeChild();
    const stdinWrites = drain(child.stdin);
    const session = new PersistentWrapperSession({ composeFile: '/tmp/dc.yml', archive: Buffer.from('x'), spawnFactory: () => child });
    await session.start();

    const chunks = [];
    const pending = session.exec('echo hi', { run_id: 'r', agent_id: 'a', tool_call_id: 'c' }, c => chunks.push(c));
    await new Promise(r => setTimeout(r, 10));

    const all = Buffer.concat(stdinWrites);
    const archiveLen = all.readUInt32BE(0);
    const record = JSON.parse(all.subarray(4 + archiveLen).toString().trim());
    assert.equal(record.command, 'echo hi');
    assert.equal(record.tool_call_id, 'c');

    child.stdout.write(JSON.stringify({
        sandbox_id: 'sbx-1', exit_code: 0, status: 'passed', stdout: 'hi', stderr: '', duration_ms: 1,
    }) + '\n');
    const { envelope } = await pending;
    assert.equal(envelope.sandbox_id, 'sbx-1');
    assert.equal(envelope.stdout, 'hi');
    session.close();
});

test('exec() forwards output_chunk NDJSON to onChunk', async () => {
    const child = makeChild();
    const session = new PersistentWrapperSession({ composeFile: '/tmp/dc.yml', archive: Buffer.from('x'), spawnFactory: () => child });
    await session.start();

    const chunks = [];
    const pending = session.exec('echo hi', { run_id: 'r', agent_id: 'a', tool_call_id: 'c' }, c => chunks.push(c));
    await new Promise(r => setTimeout(r, 10));

    child.stdout.write(JSON.stringify({
        ts: 't', kind: 'output_chunk', channel: 'stdout', run_id: 'r', agent_id: 'a',
        tool_call_id: 'c', seq: 0, payload: 'hello', flush: 'line',
    }) + '\n');
    child.stdout.write(JSON.stringify({
        sandbox_id: 'sbx-2', exit_code: 0, status: 'passed', stdout: 'hi', stderr: '', duration_ms: 1,
    }) + '\n');
    const { envelope } = await pending;
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].payload, 'hello');
    assert.equal(envelope.sandbox_id, 'sbx-2');
    session.close();
});

test('manager serializes concurrent calls for one agent into one wrapper', async () => {
    let spawned = 0;
    const spawnFactory = () => {
        spawned += 1;
        const child = makeChild();
        child.stdin.on('data', data => {
            if (!data.toString().startsWith('{')) return;
            const record = JSON.parse(data.toString());
            setTimeout(() => child.stdout.write(JSON.stringify({
                sandbox_id: 'same-sandbox', exit_code: 0, status: 'passed',
                stdout: record.command, stderr: '', duration_ms: 1,
            }) + '\n'), 5);
        });
        return child;
    };
    const manager = new SessionSandboxManager({ persistent: true, spawnFactory });
    try {
        const opts = { agentId: 'one', agentSlug: 'worker', composeFile: '/tmp/dc.yml', archive: Buffer.from('x') };
        const [a, b] = await Promise.all([
            manager.exec({ ...opts, command: 'first' }),
            manager.exec({ ...opts, command: 'second' }),
        ]);
        assert.equal(spawned, 1);
        assert.equal(a.stdout_tail_16k, 'first');
        assert.equal(b.stdout_tail_16k, 'second');
    } finally { manager.stopAll(); }
});

test('a new pinned revision replaces the persistent sandbox', async () => {
    let spawned = 0;
    const spawnFactory = () => {
        spawned += 1;
        const child = makeChild();
        child.stdin.on('data', data => {
            if (!data.toString().startsWith('{')) return;
            child.stdout.write(JSON.stringify({
                sandbox_id: `sandbox-${spawned}`, exit_code: 0, status: 'passed',
                stdout: 'ok', stderr: '', duration_ms: 1,
            }) + '\n');
        });
        return child;
    };
    const manager = new SessionSandboxManager({ persistent: true, spawnFactory });
    try {
        const opts = { agentId: 'one', agentSlug: 'worker', composeFile: '/tmp/dc.yml', archive: Buffer.from('x'), command: 'pwd' };
        const first = await manager.exec({ ...opts, revision: 'rev-a' });
        const second = await manager.exec({ ...opts, revision: 'rev-b' });
        assert.equal(spawned, 2);
        assert.notEqual(first.sandbox_id, second.sandbox_id);
    } finally { manager.stopAll(); }
});

test('manager never retries an uncertain mid-call failure as one-shot', async () => {
    let spawned = 0;
    const spawnFactory = () => {
        spawned += 1;
        const child = makeChild();
        child.stdin.on('data', data => {
            if (data.toString().startsWith('{')) setImmediate(() => child.emit('close', 1));
        });
        return child;
    };
    const manager = new SessionSandboxManager({ persistent: true, spawnFactory });
    try {
        await assert.rejects(manager.exec({ agentId: 'one', agentSlug: 'worker', composeFile: '/tmp/dc.yml', archive: Buffer.from('x'), command: 'may-write', spawnFactory }));
        assert.equal(spawned, 1);
    } finally { manager.stopAll(); }
});

test('persistent timeout closes the session before another command can reuse it', async () => {
    const child = makeChild();
    const session = new PersistentWrapperSession({ composeFile: '/tmp/dc.yml', archive: Buffer.from('x'), spawnFactory: () => child, deadlineMs: 10 });
    await session.start();
    await assert.rejects(session.exec('hang'), /deadline exceeded/);
    await assert.rejects(session.exec('next'), /unavailable/);
});

test('caller cancellation closes the persistent session', async () => {
    const child = makeChild();
    const session = new PersistentWrapperSession({ composeFile: '/tmp/dc.yml', archive: Buffer.from('x'), spawnFactory: () => child });
    await session.start();
    const controller = new AbortController();
    const pending = session.exec('hang', {}, null, controller.signal);
    controller.abort();
    await assert.rejects(pending);
    await assert.rejects(session.exec('next'), /unavailable/);
});
