import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { PersistentWrapperSession } from '../wrapper-client.mjs';

function makeChild() {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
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