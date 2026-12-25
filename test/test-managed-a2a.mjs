import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runA2AServer } from '../src/a2a/serve.mjs';
import { ensureWorkbenchPeerToken, readWorkbenchPeerToken } from '../src/factory/peer-auth.mjs';
import { RemoteTriggerTool } from '../src/tools/remote-trigger.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));
const agentCard = port => `http://127.0.0.1:${port}/.well-known/agent-card.json`;

test('retrieval synthesis preserves the bounded worker handoff and child task receipt', async t => {
    const home = await fs.mkdtemp(path.join(tmpdir(), 'bahulam-synthesis-merge-'));
    const originalCwd = process.cwd();
    const previousEnv = { ...process.env };
    const servers = [];
    t.after(async () => {
        process.chdir(originalCwd);
        for (const name of ['BAHULAM_HOME', 'B0_TOKEN', 'BAHULAM_GATEWAY_URL']) {
            if (previousEnv[name] === undefined) delete process.env[name];
            else process.env[name] = previousEnv[name];
        }
        await Promise.all(servers.filter(server => server.listening).map(close));
        await fs.rm(home, { recursive: true, force: true });
    });
    let modelCalls = 0;
    const revision = 'a'.repeat(40);
    const gateway = createServer((req, res) => {
        req.resume();
        const content = ++modelCalls === 1
            ? JSON.stringify({ engine: 'v2', revision, evidence: [{ path: 'README.md', text: 'Pinned evidence' }] })
            : 'Synthesis from pinned evidence.';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    });
    servers.push(gateway);
    process.env.BAHULAM_HOME = home;
    process.env.B0_TOKEN = 'fixture-gateway-token';
    process.env.BAHULAM_GATEWAY_URL = `http://127.0.0.1:${await listen(gateway)}/v1`;
    ensureWorkbenchPeerToken();
    const entries = [];
    for (const id of ['orchestrator', 'retrieval-worker']) {
        const reserved = createServer();
        const port = await listen(reserved);
        await close(reserved);
        const root = path.join(home, id);
        await fs.mkdir(path.join(root, '.bahulam', 'agents'), { recursive: true });
        if (id !== 'orchestrator') {
            await fs.writeFile(path.join(root, '.bahulam', 'agents', 'worker.json'), JSON.stringify({
                name: 'worker', description: 'Fixture evidence worker', prompt: 'Return pinned evidence.', tools: ['read_file'],
            }));
        }
        entries.push({ id, project_root: await fs.realpath(root), port, agent_card_url: agentCard(port),
            kind: id === 'orchestrator' ? 'orchestrator' : 'repository' });
    }
    await fs.writeFile(path.join(home, 'factory', 'agent-registry.json'), JSON.stringify({ agents: entries }));
    const requests = [];
    for (const entry of entries) {
        process.chdir(entry.project_root);
        const server = await runA2AServer({ agent: entry.kind === 'repository' ? 'worker' : 'orchestrator',
            local: true, port: entry.port,
            retrievalSynthesis: entry.kind === 'orchestrator' ? 'retrieval-worker' : null, emit() {} });
        servers.push(server);
        if (entry.kind === 'repository') server.prependListener('request', req => {
            if (req.method !== 'POST') return;
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => { requests.push(JSON.parse(body)); });
        });
    }
    const endpoint = entries[0].agent_card_url;
    const output = await RemoteTriggerTool.call({ endpoint, task: 'Explain the evidence',
        protocol: 'a2a', delegateTo: 'retrieval-worker', timeout: 15_000 });
    assert.doesNotMatch(output, /^A2A error:/);
    const result = JSON.parse(output.slice(output.indexOf('{')));
    assert.equal(result.answer, 'Synthesis from pinned evidence.');
    assert.equal(result.revision, revision);
    assert.ok(result.workerTaskId);
    const send = requests.find(request => request.params?.message);
    assert.ok(send, 'the trusted worker receives a real HTTP A2A request');
    assert.deepEqual(Object.keys(send.params.message.metadata), ['workbenchParentTaskId']);
    assert.equal(modelCalls, 2);
    const denied = await RemoteTriggerTool.call({ endpoint, task: 'Explain the evidence',
        protocol: 'a2a', delegateTo: 'another-worker', timeout: 15_000 });
    assert.match(denied, /Only the trusted retrieval worker/);
    assert.equal(modelCalls, 2);
});

test('managed Workbench registers peers, approves delegation and reports correlated events', async () => {
    const home = await fs.mkdtemp(path.join(tmpdir(), 'bahulam-managed-test-'));
    const originalCwd = process.cwd();
    const previousEnv = { ...process.env };
    const servers = [];
    try {
        let modelCalls = 0;
        const gateway = createServer((req, res) => {
            modelCalls++;
            req.resume();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'WORKER_RESULT' } }] }));
        });
        servers.push(gateway);
        process.env.BAHULAM_HOME = home;
        process.env.B0_TOKEN = 'test-gateway-token';
        process.env.BAHULAM_GATEWAY_URL = `http://127.0.0.1:${await listen(gateway)}/v1`;
        ensureWorkbenchPeerToken();

        const entries = [];
        for (const id of ['orchestrator', 'worker-one', 'worker-two']) {
            const temporaryListener = createServer();
            const port = await listen(temporaryListener);
            const root = path.join(home, id);
            await fs.mkdir(path.join(root, '.bahulam', 'agents'), { recursive: true });
            if (id !== 'orchestrator') {
                await fs.writeFile(path.join(root, '.bahulam', 'agents', 'worker.json'), JSON.stringify({
                    name: 'worker', description: 'Test worker', prompt: 'Return the task result.', tools: ['read_file'],
                }));
            }
            entries.push({ id, project_root: await fs.realpath(root), port, agent_card_url: agentCard(port),
                kind: id === 'orchestrator' ? 'orchestrator' : 'repository' });
            servers.push(temporaryListener);
        }
        await fs.writeFile(path.join(home, 'factory', 'agent-registry.json'), JSON.stringify({ agents: entries }));

        const registrations = new Map();
        const grants = new Map();
        const events = [];
        const operations = [];
        function issue({ agentId, runId, instructionDigest, workerId }) {
            const ref = randomUUID();
            grants.set(ref, { agentId, runId, instructionDigest, workerId, used: false,
                taskId: randomUUID(), attemptId: randomUUID() });
            return ref;
        }
        const adapter = {
            async registerRuntime(identity) {
                registrations.set(identity.agentId, identity);
                return { registered: true };
            },
            async claimDispatch(request) {
                operations.push(`claim:${request.agentId}`);
                const grant = grants.get(request.dispatchRef);
                if (!grant || grant.used || grant.agentId !== request.agentId || grant.workerId !== request.workerId
                    || grant.instructionDigest !== request.instructionDigest || request.operation !== undefined
                    || registrations.get(request.agentId)?.processInstanceId !== request.processInstanceId) return { authorized: false };
                grant.used = true;
                return { authorized: true, agentId: grant.agentId, runId: grant.runId, taskId: grant.taskId,
                    attemptId: grant.attemptId, a2aTaskId: request.a2aTaskId, processInstanceId: request.processInstanceId };
            },
            async authorizeDelegation({ parent, workerId, instructionDigest }) {
                operations.push(`approve:${workerId}`);
                if (workerId !== 'worker-two') return { authorized: false };
                const dispatchRef = issue({ agentId: workerId, runId: parent.runId, instructionDigest });
                return { authorized: true, workerId, dispatchRef };
            },
            async recordEvent(event) {
                if (event.runId === 'cannot-record' || (event.runId === 'cannot-complete' && event.type === 'completed')) {
                    return { recorded: false };
                }
                events.push(event);
                return { recorded: true };
            },
        };

        for (const [i, entry] of entries.entries()) {
            await close(servers[i + 1]);
            process.chdir(entry.project_root);
            servers[i + 1] = await runA2AServer({ agent: entry.kind === 'repository' ? 'worker' : 'orchestrator',
                port: entry.port, local: true, controlPlane: adapter, emit() {} });
        }
        assert.deepEqual([...registrations.keys()], entries.map(entry => entry.id));
        assert.equal(new Set([...registrations.values()].map(agent => agent.processInstanceId)).size, 3);
        const endpoint = entries[0].agent_card_url;
        const task = 'Reply with the test result';
        const send = (delegateTo, dispatchRef) => RemoteTriggerTool.call({ endpoint, task, protocol: 'a2a', delegateTo, dispatchRef, timeout: 15_000 });
        assert.match(await send('worker-two'), /requires a Control Plane dispatch reference/);
        assert.equal(modelCalls, 0);
        assert.deepEqual(events, []);

        const cannotRecord = issue({ agentId: 'orchestrator', runId: 'cannot-record', instructionDigest: hash(task), workerId: 'worker-two' });
        assert.match(await send('worker-two', cannotRecord), /did not acknowledge the runtime event/);
        assert.equal(modelCalls, 0);
        assert.ok(!operations.includes('approve:worker-two'));

        const disallowed = issue({ agentId: 'orchestrator', runId: 'denied', instructionDigest: hash(task), workerId: 'worker-one' });
        assert.match(await send('worker-one', disallowed), /did not authorize delegation/);
        assert.equal(modelCalls, 0);
        assert.ok(!operations.includes('claim:worker-one'));
        assert.deepEqual(events.filter(event => event.runId === 'denied').map(event => event.type), ['started', 'failed']);

        const approved = issue({ agentId: 'orchestrator', runId: 'approved', instructionDigest: hash(task), workerId: 'worker-two' });
        const output = await send('worker-two', approved);
        assert.match(output, /WORKER_RESULT/);
        assert.equal(modelCalls, 1);
        assert.ok(operations.indexOf('approve:worker-two') < operations.indexOf('claim:worker-two'));
        const recorded = events.filter(event => event.runId === 'approved');
        assert.deepEqual(recorded.map(event => [event.agentId, event.type]), [
            ['orchestrator', 'started'], ['worker-two', 'started'], ['worker-two', 'completed'], ['orchestrator', 'completed'],
        ]);
        for (const event of recorded) {
            assert.ok(output.includes(event.a2aTaskId));
            assert.equal(event.processInstanceId, registrations.get(event.agentId).processInstanceId);
            assert.ok(event.taskId && event.attemptId);
            for (const privateField of ['instruction', 'instructionDigest', 'dispatchRef', 'output']) assert.ok(!(privateField in event));
        }
        assert.equal(new Set(recorded.map(event => event.eventId)).size, 4);
        const taskResponse = await fetch(new URL(endpoint).origin, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0',
                'X-Bahulam-Workbench-Peer': readWorkbenchPeerToken() },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: recorded[0].a2aTaskId, historyLength: 1 } }),
        });
        const history = await taskResponse.text();
        assert.ok(history.includes(task));
        assert.ok(!history.includes(approved));
        assert.match(await send('worker-two', approved), /did not authorize this execution attempt/);
        assert.equal(modelCalls, 1);

        const cannotComplete = issue({ agentId: 'orchestrator', runId: 'cannot-complete', instructionDigest: hash(task), workerId: 'worker-two' });
        const unacknowledged = await send('worker-two', cannotComplete);
        assert.match(unacknowledged, /did not acknowledge the runtime event/);
        assert.doesNotMatch(unacknowledged, /WORKER_RESULT|\(completed\)/);
        assert.equal(modelCalls, 2);

        await close(servers[1]);
        await assert.rejects(runA2AServer({
            agent: 'orchestrator', port: entries[0].port, local: true, emit() {},
            controlPlane: { ...adapter, async registerRuntime() { return { registered: false }; } },
        }), /registration was rejected/);
    } finally {
        process.chdir(originalCwd);
        for (const name of ['BAHULAM_HOME', 'B0_TOKEN', 'BAHULAM_GATEWAY_URL']) {
            if (previousEnv[name] === undefined) delete process.env[name];
            else process.env[name] = previousEnv[name];
        }
        await Promise.all(servers.filter(server => server.listening).map(close));
        await fs.rm(home, { recursive: true, force: true });
    }
});
