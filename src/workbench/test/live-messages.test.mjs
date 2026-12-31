import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchTuiController } from '../tui-controller.mjs';
import { WorkbenchLiveMessages } from '../live-messages.mjs';
import { registerBroadcaster, tapSseEvent } from '../../daemon/event-tap.mjs';

function harness() {
    let hooks, resolve, reject;
    const events = [], saved = [], written = [];
    const session = { id: 'live-test', history: [] };
    const worker = { id: 'repo-api', kind: 'repository', project_hash: 'api' };
    const controller = createWorkbenchTuiController({ observeJournal: false, emit: e => events.push(e),
        workbench: { registry: [{ id: 'orchestrator' }, worker], mode: 'local',
            repos: [{ name: 'api', hash: 'api' }], workersByHash: new Map([['api', worker]]),
            workersByName: new Map([['api', worker]]),
            delegate: async (_text, _status, _signal, callbacks) => {
                hooks = callbacks;
                return new Promise((yes, no) => { resolve = yes; reject = no; });
            } } });
    controller.attach();
    const writer = { ensureSessionId() {}, writeUserTurn() {}, writeBahulamEvent: e => saved.push(e),
        accumulateContent: text => written.push(text), flushAssistantTurn() {} };
    return { controller, events, saved, written, session,
        run: (text = 'inspect') => controller.runTurn(text, { session, jsonlWriter: writer }),
        send: (marker, data, workerId) => hooks.onToolEvent({ marker, detail: JSON.stringify(data), workerId }),
        finish: answer => resolve({ ok: true, answer }), fail: () => reject(new Error('interrupted')) };
}

test('orchestrator and workers render before completion; root artifact is not repeated', async () => {
    const h = harness();
    try {
        const pending = h.run('@api inspect');
        const commentary = 'I am checking the repository and will verify the evidence. '.repeat(5);
        h.send('content', { text: commentary, event_id: 'root:1', message_id: 'root:1' }, 'repo-api');
        h.send('tool_call', { tool: 'RemoteTrigger', call_id: 'delegate', worker_id: 'orchestrator' });
        h.send('content', { text: 'Found the API.', worker_id: 'repo-api', message_id: 'child:1', event_id: 'child:1' });
        const live = h.events.filter(e => e.type === 'content');
        assert.deepEqual(live.map(e => [e.data.agent_id, e.data.text]), [['main', commentary], ['repo-api', 'Found the API.']]);
        assert.equal(live[1].data.parent_agent_id, 'orchestrator');
        assert.equal(h.events.some(e => e.type === 'turn_ended'), false);
        assert.ok(h.saved.some(e => e.data.text === commentary), 'live text is persisted before completion');
        const final = { text: 'Verified the API.', message_id: 'root:2', event_id: 'root:2' };
        h.send('content', final); h.send('content', final);
        h.finish(final.text);
        await pending;
        assert.equal(h.events.filter(e => e.type === 'content' && e.data.text === final.text).length, 1);
        assert.equal(h.events.filter(e => e.type === 'agent_finished' && e.data.report === final.text).length, 0);
        assert.equal(h.session.history.at(-1).content, `${commentary}\n\n${final.text}`);
        assert.deepEqual(h.written, [h.session.history.at(-1).content]);
    } finally { h.controller.detach(); }
});

test('direct worker result stays attributed and remains in the next turn context', async () => {
    const h = harness();
    try {
        const pending = h.run('@api inspect');
        h.send('content', { text: 'A: plugin. B: route.', worker_id: 'repo-api', message_id: 'worker:1' });
        h.finish('A: plugin. B: route.'); await pending;
        assert.deepEqual(h.events.filter(e => e.type === 'content').map(e => e.data.agent_id), ['repo-api']);
        assert.equal(h.session.history.at(-1).content, 'Worker repo-api:\nA: plugin. B: route.');
    } finally { h.controller.detach(); }
});

test('final-only worker fallback shows one answer, without a duplicate agent report', async () => {
    const h = harness();
    try {
        const pending = h.run('@api inspect');
        h.finish('Final-only answer.'); await pending;
        assert.equal(h.events.filter(e => e.type === 'content').length, 1);
        assert.equal(h.events.filter(e => e.type === 'agent_finished' && e.data.report).length, 0);
        assert.equal(h.session.history.at(-1).content, 'Final-only answer.');
    } finally { h.controller.detach(); }
});

test('partial messages complete once, distinct repeated messages survive, and cancellation retains output', async () => {
    const h = harness();
    try {
        const pending = h.run();
        h.send('content_partial', { text: 'Checking ', message_id: 'root:1', event_id: 'e1' });
        h.send('content_partial', { text: 'files.', message_id: 'root:1', event_id: 'e2' });
        h.send('content', { text: 'Checking files.', message_id: 'root:1', event_id: 'e3' });
        h.send('tool_call', { tool: 'read_file', call_id: 'read' });
        h.send('content', { text: 'Checking files.', message_id: 'root:2', event_id: 'e4' });
        h.send('content_partial', { text: 'Evidence so far.', message_id: 'root:3', event_id: 'e5' });
        h.controller.cancelActiveTurn(); h.fail(); await pending;
        assert.equal(h.session.history.at(-1).content,
            'Checking files.\n\nChecking files.\n\nEvidence so far.\n\nWorkbench error: interrupted');
        assert.equal(h.written.length, 1);
    } finally { h.controller.detach(); }
});

test('message identity and attribution survive the shared Rust event adapter', () => {
    const events = [];
    const unsubscribe = registerBroadcaster(e => events.push(e), { schemaVersion: 2, live: true });
    try {
        const stream = new WorkbenchLiveMessages({ turnId: 't1', emit: (type, data, opts) =>
            tapSseEvent({ type, data: { ...data, agent_id: opts.agentId, parent_agent_id: opts.parentAgentId } },
                { sessionId: 'stream-test', turnId: 't1' }) });
        stream.accept('content_partial', { text: 'Worker ', worker_id: 'repo-api', message_id: 'worker:1' });
        stream.accept('content', { text: 'Worker evidence.', worker_id: 'repo-api', message_id: 'worker:1' });
        assert.deepEqual(events.filter(e => ['text_delta', 'message_end'].includes(e.type))
            .map(e => [e.type, e.agent_id, e.data.message_id]),
        [['text_delta', 'repo-api', 'worker:1'], ['message_end', 'repo-api', 'worker:1']]);
    } finally { unsubscribe(); }
});

test('multi-block final answer and final-only runtimes do not lose or duplicate text', () => {
    const events = [];
    const stream = new WorkbenchLiveMessages({ turnId: 't1', emit: (type, data) => events.push({ type, data }) });
    stream.accept('content', { text: 'First block.' });
    stream.accept('content', { text: 'Second block.' });
    stream.finish('First block.\nSecond block.');
    assert.equal(events.length, 2);
    const fallback = new WorkbenchLiveMessages({ turnId: 't2', emit: (type, data) => events.push({ type, data }) });
    fallback.finish('Final-only answer.');
    assert.equal(events.at(-1).data.text, 'Final-only answer.');
});
