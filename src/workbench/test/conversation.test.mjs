import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeWorkbenchTurn, decodeWorkbenchTurn, conversationHistory } from '../conversation.mjs';
import { acquireAgentConversation } from '../../a2a/conversation-store.mjs';
import { createWorkbenchTuiController } from '../tui-controller.mjs';

test('Workbench sends previous conversation before the current prompt, including restored history', async () => {
    const seen = [];
    const session = { id: 'resumed', history: [{ role: 'user', content: 'What next?' },
        { role: 'assistant', content: 'A: plugins. B: API routes.' }] };
    const controller = createWorkbenchTuiController({ observeJournal: false, workbench: {
        delegate: async (task, _status, _signal, hooks) => { seen.push({ task, ...hooks.conversation }); return { ok: true, answer: 'Both done.' }; },
    } });
    controller.attach();
    await controller.runTurn('do A and B', { session });
    assert.equal(seen[0].sessionId, 'resumed');
    assert.equal(seen[0].reset, false);
    assert.deepEqual(seen[0].history.map(m => m.content), ['What next?', 'A: plugins. B: API routes.']);
    await controller.runTurn('continue', { session });
    assert.deepEqual(seen[1].history.slice(-2).map(m => m.content), ['do A and B', 'Both done.']);
    session.history.length = 0;
    await controller.runTurn('fresh task', { session });
    assert.equal(seen[2].reset, true);
    assert.deepEqual(seen[2].history, []);
    controller.detach();
});

test('the authorized task body includes conversation identity and bootstrap context', () => {
    const wire = encodeWorkbenchTurn('do A', { sessionId: 'session', history: [{ role: 'assistant', content: 'A: edit.' }] });
    const decoded = decodeWorkbenchTurn(wire);
    assert.equal(decoded.instruction, 'do A');
    assert.equal(decoded.conversation.history[0].content, 'A: edit.');
    assert.deepEqual(decodeWorkbenchTurn('plain task'), { instruction: 'plain task' });
    assert.throws(() => decodeWorkbenchTurn(encodeWorkbenchTurn('go', { sessionId: 'x', history: [{ role: 'system', content: 'bad' }] })), /bootstrap history/);
    assert.deepEqual(conversationHistory([{ role: 'user', content: 'next', interventionId: 'queued' }],
        { excludeInterventionId: 'queued' }), []);
});

test('agent history persists tool exchanges, isolates agents and sessions, and queues the same conversation', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-history-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const options = { directory, scope: 'peer', agentId: 'worker', cwd: '/repo', conversation: { sessionId: 'one' } };
    const first = await acquireAgentConversation(options);
    const history = [{ role: 'user', content: 'read file' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'read', name: 'read_file', input: { path: 'a' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', content: 'file evidence' }] },
        { role: 'assistant', content: 'File read.' }];
    let acquired = false;
    const queued = acquireAgentConversation(options).then(value => { acquired = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acquired, false);
    await first.save(history); first.release();
    const second = await queued;
    assert.deepEqual(second.history, history);
    assert.equal(second.sessionId, first.sessionId);
    second.release();
    for (const changed of [{ agentId: 'orchestrator' }, { cwd: '/another' }, { scope: 'another' }, { conversation: { sessionId: 'two' } }]) {
        const isolated = await acquireAgentConversation({ ...options, ...changed });
        assert.deepEqual(isolated.history, []); isolated.release();
    }
    const reset = await acquireAgentConversation({ ...options, conversation: { sessionId: 'one', reset: true } });
    assert.deepEqual(reset.history, []);
    assert.notEqual(reset.generation, first.generation);
    reset.release();
});

test('canceling a queued turn does not bypass the active conversation lock', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-history-cancel-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const options = { directory, scope: 'peer', agentId: 'worker', cwd: '/repo', conversation: { sessionId: 'one' } };
    const first = await acquireAgentConversation(options);
    const abort = new AbortController();
    const canceled = acquireAgentConversation({ ...options, signal: abort.signal });
    abort.abort();
    await assert.rejects(canceled, { name: 'AbortError' });
    let acquired = false;
    const last = acquireAgentConversation(options).then(value => { acquired = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acquired, false);
    first.release();
    (await last).release();
});
