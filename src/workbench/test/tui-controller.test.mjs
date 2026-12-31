import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchTuiController } from '../tui-controller.mjs';

test('an untargeted turn does not announce or finish the first worker before the orchestrator chooses', async () => {
    const events = [];
    const worker = { id: 'portal', project_hash: 'p', kind: 'repository' };
    const controller = createWorkbenchTuiController({
        workbench: {
            repos: [{ name: 'OneAdmin-Portal', hash: 'p' }],
            workersByHash: new Map([['p', worker]]), workersByName: new Map([['OneAdmin-Portal', worker]]),
            registry: [{ id: 'orchestrator' }, worker],
            delegate: async () => ({ ok: true, answer: 'Orchestrator result' }),
        },
        emit: event => events.push(event), observeJournal: false,
    });
    controller.attach();
    events.length = 0;
    await controller.runTurn('explain the edge connector');
    assert.ok(events.some(e => e.type === 'agent_status' && e.data.agent_id === 'orchestrator' && e.data.status === 'working'));
    assert.ok(!events.some(e => e.data.agent_id === 'portal' && (e.type === 'agent_finished' || e.data.status === 'working')));
    controller.detach();
});

test('createWorkbenchTuiController attaches, reapplies after /resume snapshot, and records history', async () => {
    const emitted = [];
    const registry = [
        { id: 'orchestrator', kind: 'orchestrator', workbench_mode: 'local', agent_card_url: 'http://127.0.0.1:8777/.well-known/agent-card.json' },
        { id: 'repo-api', kind: 'repository', project_hash: 'h-api', project_root: '/tmp/api', access: 'read-write', agent_card_url: 'http://127.0.0.1:29025/.well-known/agent-card.json' },
        {
            id: 'repo-db', kind: 'repository', project_hash: 'h-db', project_root: '/tmp/db', access: 'read-only',
            agent_card_url: 'http://127.0.0.1:54321/.well-known/agent-card.json',
            compiled_worker: { definition_id: 'project.db-reviewer', definition_version: 1, definition_hash: 'deadbeef1234' },
        },
    ];

    const controller = createWorkbenchTuiController({
        workbench: {
            repos: [{ root: '/tmp/api', name: 'api', hash: 'h-api' }],
            workersByHash: new Map([['h-api', registry[1]]]),
            workersByName: new Map([['api', registry[1]], ['project.db-reviewer', registry[2]]]),
            registry,
            mode: 'local',
            orchestrator: registry[0],
            cwd: '/tmp/workspace',
            delegate: async (text, _onStatus, _signal, hooks) => {
                hooks.onToolEvent({ marker: 'tool_call', detail: JSON.stringify({ call_id: 'c1', tool: 'read_file' }), workerId: 'repo-api' });
                hooks.onToolEvent({ marker: 'tool_done', detail: JSON.stringify({ call_id: 'c1', tool: 'read_file', success: true, duration_ms: 15 }), workerId: 'repo-api' });
                hooks.onUsage({ input_tokens: 200, output_tokens: 60, cost_usd: 0.0005, model: 'claude-sonnet' });
                return { ok: true, answer: `Answered: ${text}` };
            },
        },
        emit: event => emitted.push(event),
        observeJournal: false,
    });

    controller.attach();
    assert.ok(emitted.some(e => e.type === 'session_info' && e.data.product === 'workbench'));
    assert.ok(emitted.some(e => e.type === 'agent_spawned' && e.data.agent_id === 'orchestrator' && e.data.parent_agent_id === 'main'));
    assert.ok(emitted.some(e => e.type === 'agent_spawned' && e.data.agent_id === 'repo-db' && e.data.type === 'project.db-reviewer@v1'));

    // Reapplying after a /resume transcript_snapshot restores workbench header + live A2A agents.
    emitted.length = 0;
    controller.reapply();
    assert.ok(emitted.some(e => e.type === 'session_info' && e.data.product === 'workbench'));
    assert.ok(emitted.some(e => e.type === 'agent_spawned' && e.data.agent_id === 'repo-api'));
    assert.ok(emitted.some(e => e.type === 'plan' && e.data.items.some(item => item.includes('project.db-reviewer@v1'))));

    // Running a turn persists user + assistant messages into session.history and jsonlWriter for /resume.
    const written = [];
    const session = { id: 'wb-sess-1', history: [], turns: 0, inputTokens: 0, outputTokens: 0, totalCost: 0 };
    const jsonlWriter = {
        sessionId: 'wb-sess-1',
        ensureSessionId() {},
        writeUserTurn: msg => written.push(['user', msg]),
        accumulateContent: msg => written.push(['assistant', msg]),
        setTurnUsage: usage => written.push(['usage', usage]),
        flushAssistantTurn: () => written.push(['flush']),
    };

    const res = await controller.runTurn('@api check status', { session, jsonlWriter });
    assert.equal(res.ok, true);
    assert.equal(session.history.length, 2);
    assert.equal(session.history[0].content, '@api check status');
    assert.equal(session.history[1].content, 'Answered: @api check status');
    assert.equal(session.inputTokens, 200);
    assert.equal(session.model, 'claude-sonnet');
    assert.ok(written.some(([kind]) => kind === 'user'));
    assert.ok(written.some(([kind]) => kind === 'assistant'));
    assert.ok(emitted.some(e => e.type === 'tool_call' && e.data.agent_id === 'repo-api' && e.data.tool === 'read_file'));
    assert.ok(emitted.some(e => e.type === 'usage_update' && e.data.per_agent?.['repo-api']?.total_tokens === 260));

    // Journal specialist subagent events map cleanly under owning worker.
    controller.handleJournalEvent({ kind: 'subagent.started', agentId: 'repo-db', subagentRunId: 'spec-1', subagent: 'db-specialist' });
    assert.ok(emitted.some(e => e.type === 'agent_spawned' && e.data.agent_id === 'spec-1' && e.data.parent_agent_id === 'repo-db'));

    controller.detach();
});

function steeringHarness({ mode = 'local', outcome = 'accepted' } = {}) {
    let finish; let hooks; let request;
    const events = []; const persisted = [];
    const worker = { id: 'repo-api', kind: 'repository' };
    const session = { history: [], turns: 0 };
    const jsonlWriter = { ensureSessionId() {}, writeUserTurn() {}, accumulateContent() {}, flushAssistantTurn() {},
        persistFollowup: async (item, options) => persisted.push({ ...item, initial: !!options?.initial }) };
    const controller = createWorkbenchTuiController({ observeJournal: false, emit: event => events.push(event),
        workbench: { mode, repos: [{ name: 'api', hash: 'api' }], workersByHash: new Map([['api', worker]]),
            workersByName: new Map([['api', worker]]), registry: [worker],
            delegate: async (_text, _status, signal, received) => {
                hooks = received;
                hooks.onAccepted({ taskId: 'root-task' });
                return new Promise(resolve => {
                    finish = () => resolve({ ok: true, answer: 'finished' });
                    signal.addEventListener('abort', () => resolve(false), { once: true });
                });
            },
            sendIntervention: async value => { request = value; return { status: outcome }; },
        } });
    controller.attach();
    return { controller, session, jsonlWriter, events, persisted,
        get hooks() { return hooks; }, get request() { return request; }, finish: () => finish() };
}

test('live @worker follow-up stays in the running task and is persisted once', async () => {
    const h = steeringHarness();
    const turn = h.controller.runTurn('original task', h);
    assert.equal(h.controller.isRunning, true);
    await h.controller.submitFollowup('@api inspect auth too');
    assert.equal(h.request.taskId, 'root-task');
    assert.equal(h.request.workerId, 'repo-api');
    assert.equal(h.request.instruction, 'inspect auth too');
    h.hooks.onToolEvent({ marker: 'user_intervention_delivered', detail: JSON.stringify({ intervention_id: h.request.interventionId }) });
    h.finish();
    const result = await turn;
    assert.deepEqual(result.nextFollowups, []);
    assert.equal(h.persisted.filter(row => row.initial).length, 1);
    assert.equal(h.persisted.at(-1).status, 'delivered');
    assert.ok(h.events.some(row => row.type === 'followup_applied'));
    assert.equal(h.session.history.filter(row => row.content === '@api inspect auth too').length, 1);
    assert.equal(h.controller.isRunning, false);
    h.controller.detach();
});

test('late or inactive worker follow-ups queue once; canceled follow-ups are held', async () => {
    for (const cancel of [false, true]) {
        const h = steeringHarness({ outcome: 'queued_next_turn' });
        const turn = h.controller.runTurn('original task', h);
        await h.controller.submitFollowup('@api next task');
        if (cancel) h.controller.cancelActiveTurn(); else h.finish();
        const result = await turn;
        assert.equal(result.nextFollowups.length, cancel ? 0 : 1);
        assert.equal(h.persisted.at(-1).status, cancel ? 'held' : 'queued');
        assert.equal(h.events.some(row => row.type === 'followup_held'), cancel);
        h.controller.detach();
    }
});

test('managed steering queues without bypassing the Control Plane', async () => {
    const h = steeringHarness({ mode: 'managed' });
    const turn = h.controller.runTurn('original task', h);
    await h.controller.submitFollowup('more context');
    assert.equal(h.request, undefined);
    h.finish();
    assert.equal((await turn).nextFollowups.length, 1);
    h.controller.detach();
});

test('refresh keeps unrelated workspaces out of the session topology', async () => {
    const current = { id: 'current', kind: 'repository', project_hash: 'current' };
    const stale = { id: 'old-platform', kind: 'repository', project_hash: 'old' };
    const registry = [{ id: 'orchestrator' }, current, stale];
    const controller = createWorkbenchTuiController({ observeJournal: false, readRegistry: () => registry,
        workbench: { sessionWorkerIds: ['current'], registry, repos: [{ name: 'current', hash: 'current' }],
            workersByHash: new Map([['current', current]]) } });
    controller.attach();
    await controller.refresh();
    assert.equal(controller.agentEntries.has('current'), true);
    assert.equal(controller.agentEntries.has('old-platform'), false);
    controller.detach();
});
