import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchTuiController } from '../tui-controller.mjs';

test('automatic delegation accounts for each task once across stream, journal and artifact totals', async () => {
    const events = []; const persisted = [];
    const session = { history: [], inputTokens: 100, outputTokens: 20, totalCost: 1 };
    let turn = 0;
    const controller = createWorkbenchTuiController({ observeJournal: false, emit: e => events.push(e),
        workbench: { registry: [{ id: 'orchestrator' }, { id: 'api', kind: 'repository' }, { id: 'docs', kind: 'repository' }],
            delegate: async (_text, _status, _signal, hooks) => {
                const root = `root-${++turn}`;
                hooks.onAccepted({ taskId: root });
                const snapshot = (taskId, agentId, revision, state, input, cost, start, end) => ({
                    taskId, agentId, revision, state, runId: root, parentTaskId: taskId === root ? undefined : root,
                    startedAt: start, updatedAt: end, ...(state === 'working' ? {} : { finishedAt: end }),
                    usage: { input_tokens: input, output_tokens: input / 10, cost_usd: cost } });
                const send = data => {
                    hooks.onToolEvent({ marker: 'workbench_task', detail: JSON.stringify(data) });
                    controller.handleJournalEvent({ kind: 'task.snapshot', ...data });
                };
                send(snapshot(root, 'orchestrator', 1, 'working', 0, 0, 1000, 1000));
                send(snapshot(`api-${turn}`, 'api', 1, 'working', 10, 0.1, 2000, 2500));
                send(snapshot(`api-${turn}`, 'api', 2, 'completed', 20, 0.2, 2000, 4000));
                send(snapshot(`docs-${turn}`, 'docs', 1, 'completed', 30, 0.3, 4000, 7000));
                send(snapshot(`api-retry-${turn}`, 'api', 1, 'failed', 10, 0.1, 7000, 8000));
                send(snapshot(root, 'orchestrator', 2, 'completed', 10, 0.1, 1000, 9000));
                // Stale and unrelated events must not reset the timer or inflate usage.
                send(snapshot(`api-${turn}`, 'api', 1, 'working', 10, 0.1, 2000, 2500));
                send({ ...snapshot('unrelated', 'api', 1, 'completed', 9000, 9, 1000, 9000), runId: 'other', parentTaskId: 'other' });
                hooks.onUsage({ input_tokens: 7000, output_tokens: 700, cost_usd: 70 });
                return { ok: true, answer: 'Evidence collected', usage: { input_tokens: 7000, cost_usd: 70 } };
            } } });
    controller.attach();
    const jsonlWriter = { ensureSessionId() {}, writeUserTurn() {}, accumulateContent() {}, flushAssistantTurn() {},
        setTurnUsage: usage => persisted.push(usage) };
    await controller.runTurn('inspect the system', { session, jsonlWriter });
    assert.equal(session.inputTokens, 170);
    assert.equal(session.outputTokens, 27);
    assert.ok(Math.abs(session.totalCost - 1.7) < 1e-9);
    assert.equal(persisted[0].input_tokens, 70);
    const status = id => events.filter(e => e.type === 'agent_status' && e.data.agent_id === id).at(-1).data;
    assert.equal(status('api').elapsed_ms, 3000);
    assert.equal(status('api').status, 'failed');
    assert.equal(status('docs').elapsed_ms, 3000);
    assert.equal(status('docs').status, 'online');
    assert.equal(status('orchestrator').elapsed_ms, 8000);
    assert.equal(events.findLast(e => e.type === 'usage_update').data.per_agent.api.total_tokens, 33);
    assert.ok(Math.abs(events.findLast(e => e.type === 'turn_ended').data.turn_cost_usd - 0.7) < 1e-9);
    controller.reapply();
    assert.equal(status('api').elapsed_ms, 3000);
    assert.equal(status('api').status, 'failed');
    await controller.runTurn('inspect again', { session, jsonlWriter });
    assert.equal(session.inputTokens, 240);
    assert.equal(events.findLast(e => e.type === 'usage_update').data.per_agent.api.total_tokens, 66);
    controller.detach();
});

test('canceling a turn freezes active worker timers and preserves observed usage', async () => {
    const events = []; const session = { history: [] };
    const controller = createWorkbenchTuiController({ observeJournal: false, emit: e => events.push(e),
        workbench: { registry: [{ id: 'orchestrator' }, { id: 'api', kind: 'repository' }],
            delegate: async (_text, _status, signal, hooks) => {
                hooks.onAccepted({ taskId: 'root' });
                for (const [taskId, agentId] of [['root', 'orchestrator'], ['child', 'api']]) {
                    hooks.onToolEvent({ marker: 'workbench_task', detail: JSON.stringify({ taskId, agentId,
                        parentTaskId: taskId === 'child' ? 'root' : undefined, runId: 'root', revision: 1, state: 'working',
                        startedAt: Date.now() - 1000, updatedAt: Date.now(), usage: { input_tokens: 5, cost_usd: 0.1 } }) });
                }
                return new Promise(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }));
            } } });
    controller.attach();
    const running = controller.runTurn('inspect', { session });
    controller.cancelActiveTurn();
    assert.equal((await running).ok, false);
    for (const id of ['orchestrator', 'api']) {
        const final = events.filter(e => e.type === 'agent_status' && e.data.agent_id === id).at(-1).data;
        assert.equal(final.status, 'cancelled');
        assert.ok(final.elapsed_ms >= 1000);
    }
    assert.equal(session.inputTokens, 10);
    assert.equal(session.totalCost, 0.2);
    controller.detach();
});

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
