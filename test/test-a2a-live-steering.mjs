import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runA2AServer } from '../src/a2a/serve.mjs';
import { ensureWorkbenchPeerToken } from '../src/factory/peer-auth.mjs';
import { RemoteTriggerTool, sendA2AIntervention } from '../src/tools/remote-trigger.mjs';
import { A2A_TASK_TIMEOUT_MS, TaskControl } from '../src/a2a/task-control.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
const until = async predicate => {
    for (let n = 0; n < 300; n++) { if (await predicate()) return; await delay(10); }
    assert.fail('Timed out waiting for fixture state');
};

test('task mailboxes isolate targets, deduplicate, reject conflicting IDs, and cancel only owned children', async () => {
    assert.equal(A2A_TASK_TIMEOUT_MS, 300000);
    const abort = new AbortController();
    const received = []; const canceled = []; const emitted = [];
    const control = new TaskControl({ signal: abort.signal, orchestrator: true,
        emit: (type, data) => emitted.push({ type, data }),
        steerChild: async (child, input) => { received.push([child.workerId, input.instruction]); return { status: 'accepted' }; } });
    control.addChild({ taskId: 'one', workerId: 'a', cancel: async () => canceled.push('a') });
    const remove = control.addChild({ taskId: 'two', workerId: 'b', cancel: async () => canceled.push('b') });
    const input = { instruction: 'focus', interventionId: 'id-1', workerId: 'a' };
    assert.equal((await control.submit(input)).status, 'accepted');
    assert.deepEqual(received, [['a', 'focus']]);
    assert.equal(control.hasPending(), false);
    assert.equal((await control.submit(input)).status, 'duplicate');
    await assert.rejects(control.submit({ ...input, instruction: 'different' }), /another instruction/);
    assert.equal((await control.submit({ ...input, interventionId: 'inactive', workerId: 'c' })).status, 'queued_next_turn');
    await control.submit({ instruction: 'all', interventionId: 'id-2' });
    assert.deepEqual(control.take(), [{ instruction: 'all', interventionId: 'id-2' }]);
    assert.deepEqual(received.slice(1), [['a', 'all'], ['b', 'all']]);
    control.delivered('id-2'); control.delivered('id-2');
    assert.equal(emitted.filter(e => e.type === 'user_intervention_delivered').length, 1);
    remove();
    abort.abort();
    await until(() => canceled.length === 1);
    assert.deepEqual(canceled, ['a']);
    assert.equal((await control.submit({ instruction: 'late', interventionId: 'late' })).status, 'queued_next_turn');
    control.close();
});

test('real A2A: live follow-up reaches a running worker; Esc and timeout cancel its tree, preserving a sibling', { timeout: 30000 }, async t => {
    const originalCwd = process.cwd(); const originalEnv = { ...process.env };
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-steering-'));
    const servers = []; const waiting = new Map(); const prompts = []; const closed = new Set();
    t.after(async () => {
        process.chdir(originalCwd);
        for (const key of ['BAHULAM_HOME', 'BAHULAM_GATEWAY_URL', 'B0_TOKEN']) {
            if (originalEnv[key] === undefined) delete process.env[key]; else process.env[key] = originalEnv[key];
        }
        await Promise.all(servers.map(close));
        await fs.rm(home, { recursive: true, force: true });
    });
    process.env.BAHULAM_HOME = home; process.env.B0_TOKEN = 'steering-fixture-token';
    ensureWorkbenchPeerToken();
    let workerEndpoint;
    const gateway = createServer(async (req, res) => {
        let raw = ''; for await (const part of req) raw += part;
        const { messages, tools = [] } = JSON.parse(raw);
        prompts.push(messages);
        const last = messages.at(-1);
        const firstUser = messages.find(m => m.role === 'user')?.content || '';
        const respond = message => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }));
        };
        if (last.role !== 'tool' && tools.some(tool => tool.function.name === 'RemoteTrigger')) {
            respond({ tool_calls: [{ id: 'call-child', type: 'function', function: {
                name: 'RemoteTrigger', arguments: JSON.stringify({ endpoint: workerEndpoint, task: firstUser }),
            } }] });
        } else if (last.role === 'tool') respond({ content: 'Orchestrator collected child evidence.' });
        else if (messages.filter(m => m.role === 'user').length > 1) respond({ content: 'Applied: ' + last.content });
        else {
            waiting.set(firstUser, () => respond({ content: 'Initial answer.' }));
            res.on('close', () => closed.add(firstUser));
        }
    });
    servers.push(gateway);
    process.env.BAHULAM_GATEWAY_URL = `http://127.0.0.1:${await listen(gateway)}/v1`;
    const entries = [];
    for (const slug of ['orchestrator', 'worker']) {
        const root = path.join(home, slug);
        await fs.mkdir(path.join(root, '.bahulam', 'agents'), { recursive: true });
        await fs.writeFile(path.join(root, '.bahulam', 'agents', slug + '.json'), JSON.stringify({
            name: slug, prompt: 'Follow the task and additional user instructions.',
            tools: slug === 'orchestrator' ? ['RemoteTrigger'] : ['read_file'], max_iterations: 5,
        }));
        const reservation = createServer(); const port = await listen(reservation); await close(reservation);
        entries.push({ id: slug === 'worker' ? 'repo-worker' : slug, kind: slug === 'worker' ? 'repository' : 'orchestrator',
            agent_slug: slug, project_root: root, port, agent_card_url: `http://127.0.0.1:${port}/.well-known/agent-card.json` });
    }
    await fs.writeFile(path.join(home, 'factory', 'agent-registry.json'), JSON.stringify({ agents: entries }));
    for (const entry of entries) {
        process.chdir(entry.project_root);
        servers.push(await runA2AServer({ agent: entry.agent_slug, port: entry.port, local: true, emit() {} }));
    }
    workerEndpoint = entries[1].agent_card_url;
    const endpoint = entries[0].agent_card_url;
    const send = input => RemoteTriggerTool.call({ endpoint, protocol: 'a2a', timeout: 10000, ...input });
    const run = async ({ task, targeted = false, timeout = 10000 }) => {
        const abort = new AbortController(); let reference; const events = [];
        const result = send({ task, signal: abort.signal, timeout, ...(targeted ? { delegateTo: 'repo-worker' } : {}),
            onAccepted: value => { reference = value; }, onEvent: value => events.push(value) });
        await until(() => reference && waiting.has(task));
        return { abort, reference, result, events };
    };
    const first = await run({ task: 'first-task', targeted: true });
    const route = `${new URL(endpoint).origin}/_bahulam/tasks/${first.reference.taskId}/interventions`;
    assert.equal((await fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    const intervention = { endpoint, taskId: first.reference.taskId, instruction: 'focus on security', interventionId: 'live-1', workerId: 'repo-worker' };
    assert.equal((await sendA2AIntervention(intervention)).status, 'accepted');
    assert.equal((await sendA2AIntervention(intervention)).status, 'duplicate');
    waiting.get('first-task')();
    assert.match(await first.result, /Applied: focus on security/);
    assert.ok(first.events.some(e => e.marker === 'user_intervention_delivered' && JSON.parse(e.detail).intervention_id === 'live-1'));
    assert.equal((await sendA2AIntervention(intervention)).status, 'queued_next_turn');

    const sibling = await run({ task: 'sibling-task', targeted: true });
    const canceled = await run({ task: 'cancel-task' }); // Model-created RemoteTrigger must be tracked too.
    canceled.abort.abort();
    assert.match(await canceled.result, /canceled/);
    await until(() => closed.has('cancel-task'));
    const inFlight = async () => (await (await fetch(new URL('/readyz', workerEndpoint))).json()).inFlight;
    await until(async () => await inFlight() === 1);
    assert.equal(closed.has('sibling-task'), false);
    // Unaddressed follow-up reaches orchestrator and its active child without waiting for RemoteTrigger.
    assert.equal((await sendA2AIntervention({ endpoint, taskId: sibling.reference.taskId,
        instruction: 'include evidence', interventionId: 'live-2' })).status, 'accepted');
    waiting.get('sibling-task')();
    assert.match(await sibling.result, /Applied: include evidence/);
    await until(async () => await inFlight() === 0);

    const timed = await run({ task: 'timeout-task', targeted: true, timeout: 750 });
    assert.match(await timed.result, /timed out/);
    await until(() => closed.has('timeout-task'));
    await until(async () => await inFlight() === 0);
});
