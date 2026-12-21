import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { createCodeAdmission } from './admission.mjs';
import { createGenerationStore } from './generation-store.mjs';
import { encodeWorkerFrame, FRAME_LIMIT, startCodeWorker } from './worker-client.mjs';

const interpreter = process.env.BAHULAM_TEST_WORKER_PYTHON;
const script = fileURLToPath(new URL('../../../worker/knowledge_v2_worker/__main__.py', import.meta.url));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const fixture = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-worker-')));
const projectRoot = fs.realpathSync.native(fs.mkdirSync(path.join(fixture, 'project'), { recursive: true }));
const home = fs.realpathSync.native(fs.mkdirSync(path.join(fixture, 'home'), { recursive: true }));
process.env.BAHULAM_HOME = home;

function git(args, input) {
    return execFileSync('git', ['-C', projectRoot, ...args], { input, encoding: 'utf8', windowsHide: true }).trim();
}
function commit(source) {
    fs.writeFileSync(path.join(projectRoot, 'main.js'), source);
    git(['add', '--', 'main.js']);
    return git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit-tree', git(['write-tree'])], 'Synthetic worker fixture\n');
}
git(['init', '-q']);
const revision = commit('export const value = 1;\n');
const nextRevision = commit('export const value = 2;\n');
const authorize = ({ projectRoot: root, revision: commit }) =>
    root === projectRoot && (commit === revision || commit === nextRevision);
const admission = createCodeAdmission({ projectRoot, revision, authorize });

function options(workerScript = script, extra = {}) {
    return { interpreter, script: workerScript, runtimeDirectory: fixture, expectedBuild: hash(workerScript),
        admission, projectRoot, revision, startupMs: 3000, requestMs: 350, shutdownMs: 1000, ...extra };
}

function fake(name, body) {
    const file = path.join(fixture, name + '.py');
    fs.writeFileSync(file, [
        'import hashlib, json, os, sys, time',
        'def reply(request, result):',
        '    print(json.dumps({**request, "result": result}), flush=True)',
        'request = json.loads(sys.stdin.readline())',
        'reply(request, {"build": hashlib.sha256(open(__file__, "rb").read()).hexdigest(), "capabilities": ["inspect"]})',
        'request = json.loads(sys.stdin.readline())',
        ...body,
    ].join('\n'));
    return file;
}

test('Python handshake, scoped operations, bounded queue and graceful shutdown', { skip: !interpreter }, async () => {
    const worker = await startCodeWorker(options());
    try {
        const result = worker.inspect(projectRoot, revision);
        assert.throws(() => worker.inspect(projectRoot, revision), { code: 'ERR_KNOWLEDGE_WORKER_BUSY' });
        assert.deepEqual(await result, { status: 'ok' });
        assert.throws(() => worker.inspect(projectRoot, nextRevision), { code: 'ERR_KNOWLEDGE_ENGINE_REVISION_MISMATCH' });
        assert.throws(() => worker.inspect(fixture, revision), { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
    } finally { await worker.close(); }
});

test('worker validates raw envelopes, protocol and bound revision', { skip: !interpreter }, () => {
    const frame = (fields = {}) => encodeWorkerFrame({
        version: '1.0', id: randomUUID(), operation: 'hello', identity: admission.identity, ...fields,
    });
    const cases = [
        frame({ version: '2.0' }),
        Buffer.from('{broken\n'),
        Buffer.alloc(FRAME_LIMIT + 1, 0x61),
        frame({ id: 10 }),
        Buffer.concat([frame(), frame({ operation: 'inspect', identity: { ...admission.identity, revision: nextRevision } })]),
    ];
    for (const input of cases) {
        const response = spawnSync(interpreter, ['-I', '-B', script], { input, timeout: 3000 });
        assert.equal(response.status, 2);
    }
    assert.throws(() => encodeWorkerFrame({ data: 'x'.repeat(FRAME_LIMIT) }), { code: 'ERR_KNOWLEDGE_WORKER_LIMIT' });
});

test('parent bounds worker output and deadlines and can restart after failure', { skip: !interpreter }, async () => {
    const faults = [
        ['malformed', ['print("{broken", flush=True)'], 'PROTOCOL'],
        ['wrong-id', ['request["id"] = "different"', 'reply(request, {"status": "ok"})'], 'PROTOCOL'],
        ['wrong-scope', ['request["identity"]["revision"] = "0" * 40', 'reply(request, {"status": "ok"})'], 'PROTOCOL'],
        ['wrong-version', ['request["version"] = "2.0"', 'reply(request, {"status": "ok"})'], 'PROTOCOL'],
        ['oversize-output', ['print("x" * 1048576, flush=True)'], 'LIMIT'],
        ['oversize-diagnostics', ['sys.stderr.write("x" * 16385)', 'sys.stderr.flush()', 'time.sleep(5)'], 'LIMIT'],
        ['timeout', ['time.sleep(5)'], 'TIMEOUT'],
        ['crash', ['sys.exit(9)'], 'EXIT'],
    ];
    for (const [name, lines, code] of faults) {
        const worker = await startCodeWorker(options(fake(name, lines)));
        await assert.rejects(worker.inspect(projectRoot, revision), { code: 'ERR_KNOWLEDGE_WORKER_' + code });
        await assert.rejects(worker.close(), { code: 'ERR_KNOWLEDGE_WORKER_' + code });
    }
    const silent = path.join(fixture, 'silent.py');
    fs.writeFileSync(silent, 'import time\ntime.sleep(5)\n');
    await assert.rejects(startCodeWorker(options(silent, { startupMs: 150 })), { code: 'ERR_KNOWLEDGE_WORKER_TIMEOUT' });
    await assert.rejects(startCodeWorker(options(script, { interpreter: path.join(fixture, 'missing.exe') })),
        { code: 'ERR_KNOWLEDGE_WORKER_START' });
    await assert.rejects(startCodeWorker(options(script, { expectedBuild: '0'.repeat(64) })),
        { code: 'ERR_KNOWLEDGE_WORKER_PROTOCOL' });
    const projectScript = path.join(projectRoot, 'untrusted.py');
    fs.writeFileSync(projectScript, 'raise AssertionError("must never execute")\n');
    await assert.rejects(startCodeWorker(options(projectScript)), { code: 'ERR_KNOWLEDGE_WORKER_CONFIG' });
    const hangClose = await startCodeWorker(options(fake('shutdown-timeout', ['time.sleep(5)']), { shutdownMs: 150 }));
    await assert.rejects(hangClose.close(), { code: 'ERR_KNOWLEDGE_WORKER_TIMEOUT' });
    const restarted = await startCodeWorker(options());
    assert.deepEqual(await restarted.inspect(projectRoot, revision), { status: 'ok' });
    await restarted.close();
});

test('worker environment omits credentials and Python import overrides', { skip: !interpreter }, async () => {
    process.env.BAHULAM_STAGE5_FAKE_SECRET = 'synthetic';
    process.env.PYTHONPATH = fixture;
    const worker = await startCodeWorker(options(fake('environment', [
        'assert "BAHULAM_STAGE5_FAKE_SECRET" not in os.environ and "PYTHONPATH" not in os.environ',
        'assert os.getcwd() == os.environ["TEMP"]',
        'reply(request, {"status": "ok"})',
        'request = json.loads(sys.stdin.readline())',
        'reply(request, {"status": "ok"})',
    ])));
    try { assert.deepEqual(await worker.inspect(projectRoot, revision), { status: 'ok' }); }
    finally { await worker.close(); }
});

test('generation publication rejects interrupted, competing and corrupt output', () => {
    const store = (commit) => {
        const grant = createCodeAdmission({ projectRoot, revision: commit, authorize });
        const source = grant.readCommittedSource(projectRoot, commit, 'main.js');
        return createGenerationStore({ admission: grant, projectRoot, revision: commit,
            requiredArtifacts: ['code.json'], verifySource: (_, artifacts) => artifacts['code.json'].equals(source),
        });
    };
    const storeA = store(revision);
    const storeB = store(nextRevision);
    const artifact = (value) => ({ 'code.json': Buffer.from('export const value = ' + value + ';\n') });
    const a = storeA.stage(artifact(1));
    assert.throws(() => storeA.read(), { code: 'ERR_KNOWLEDGE_INDEX_UNAVAILABLE' });
    storeA.publish(a);
    const b = storeB.stage(artifact(2));
    const competing = storeB.stage(artifact(2));
    assert.throws(() => storeB.stage(artifact(3)), { code: 'ERR_KNOWLEDGE_INDEX_INTEGRITY' });
    assert.deepEqual(storeA.read(), artifact(1));
    assert.throws(() => storeB.read(), { code: 'ERR_KNOWLEDGE_INDEX_REVISION' });
    const root = admission.indexLocation(projectRoot, revision, 'index');
    const legacy = path.join(root, '..', '..', '..', 'index');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'v1-marker'), 'unchanged');
    const incomplete = storeB.stage(artifact(2));
    fs.renameSync(path.join(root, 'generations', incomplete.id, 'code.json'),
        path.join(root, 'generations', incomplete.id, 'interrupted.json'));
    assert.throws(() => storeB.publish(incomplete), { code: 'ERR_KNOWLEDGE_INDEX_INTEGRITY' });
    assert.deepEqual(storeA.read(), artifact(1));
    storeB.publish(b);
    assert.throws(() => storeB.publish(competing), { code: 'ERR_KNOWLEDGE_INDEX_CONFLICT' });
    assert.deepEqual(storeB.read(), artifact(2));
    assert.throws(() => storeA.read(), { code: 'ERR_KNOWLEDGE_INDEX_REVISION' });
    fs.writeFileSync(path.join(root, 'generations', b.id, 'code.json'), 'corrupt');
    assert.throws(() => storeB.read(), { code: 'ERR_KNOWLEDGE_INDEX_INTEGRITY' });
    assert.equal(fs.readFileSync(path.join(legacy, 'v1-marker'), 'utf8'), 'unchanged');
});

test('independent publishers contend for exactly one activation slot', async () => {
    const root = path.join(fixture, 'concurrent');
    const bound = {
        indexLocation: () => root,
        verifyIndex: () => admission.identity,
        verifyRetrieval: () => admission.identity,
    };
    const store = createGenerationStore({ admission: bound, projectRoot, revision, requiredArtifacts: ['code.json'],
        verifySource: (_, artifacts) => artifacts['code.json'].toString() === '{}' });
    const staged = [store.stage({ 'code.json': Buffer.from('{}') }), store.stage({ 'code.json': Buffer.from('{}') })];
    const barrier = new SharedArrayBuffer(4);
    const contenders = staged.map(generation => new Worker(
        [
            'const { parentPort, workerData } = require("node:worker_threads");',
            '(async () => {',
            '  const { createGenerationStore } = await import(workerData.module);',
            '  const scope = { indexLocation: () => workerData.root, verifyIndex: () => workerData.identity };',
            '  const store = createGenerationStore({ admission: scope, requiredArtifacts: ["code.json"], verifySource: () => true });',
            '  const signal = new Int32Array(workerData.barrier);',
            '  Atomics.add(signal, 0, 1); Atomics.notify(signal, 0);',
            '  while (Atomics.load(signal, 0) < 2) Atomics.wait(signal, 0, 1, 1000);',
            '  try { store.publish(workerData.generation); parentPort.postMessage("published"); }',
            '  catch (error) { parentPort.postMessage(error.code); }',
            '})();',
        ].join('\n'),
        { eval: true, workerData: { root, generation, identity: admission.identity, barrier,
            module: new URL('./generation-store.mjs', import.meta.url).href } },
    ));
    try {
        const results = await Promise.all(contenders.map(worker => new Promise((resolve, reject) => {
            worker.once('message', resolve);
            worker.once('error', reject);
        })));
        assert.deepEqual(results.sort(), ['ERR_KNOWLEDGE_INDEX_CONFLICT', 'published']);
        assert.equal(store.read()['code.json'].toString(), '{}');
    } finally { await Promise.all(contenders.map(worker => worker.terminate())); }
});

test('terminating a publisher before activation leaves the previous generation active', async () => {
    const root = path.join(fixture, 'terminated');
    const identity = admission.identity;
    const scope = { indexLocation: () => root, verifyIndex: () => identity, verifyRetrieval: () => identity };
    const store = createGenerationStore({ admission: scope, requiredArtifacts: ['code.json'], verifySource: () => true });
    store.publish(store.stage({ 'code.json': Buffer.from('{"value":"old"}') }));
    const code = [
        'const { createGenerationStore } = await import(process.argv[1]);',
        'const identity = JSON.parse(process.argv[2]);',
        'const admission = { indexLocation: () => process.argv[3], verifyIndex: () => identity };',
        'const store = createGenerationStore({ admission, requiredArtifacts: ["code.json"], verifySource: () => true });',
        'const staged = store.stage({ "code.json": Buffer.from(\'{"value":"unpublished"}\') });',
        'process.stdout.write(JSON.stringify(staged) + "\\n");',
        'setInterval(() => {}, 1000);',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', code,
        new URL('./generation-store.mjs', import.meta.url).href, JSON.stringify(identity), root],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise(resolve => child.once('close', resolve));
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
        let output = '';
        const staged = await new Promise((resolve, reject) => {
            child.stdout.on('data', bytes => {
                output += bytes.toString();
                if (output.includes('\n')) resolve(JSON.parse(output));
            });
            child.once('error', reject);
            child.once('close', () => reject(new Error('Publisher exited before staging.')));
        });
        child.kill('SIGKILL');
        await exited;
        assert.equal(store.read()['code.json'].toString(), '{"value":"old"}');
        assert.ok(fs.existsSync(path.join(root, 'generations', staged.id, 'manifest.json')));
    } finally {
        clearTimeout(timer);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
    }
});
