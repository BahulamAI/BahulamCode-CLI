import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskTelemetry, TaskTelemetryLedger } from '../task-telemetry.mjs';

test('task telemetry publishes cumulative exclusive usage and a single terminal revision', () => {
    const emitted = [];
    let now = 1000;
    const publish = createTaskTelemetry({ agentId: 'worker', taskId: 'child', parentTaskId: 'root',
        runId: () => 'run', now: () => now, publish: value => emitted.push(value) });
    publish('working'); now = 2000;
    publish('working', { input_tokens: 10, output_tokens: 5 }); now = 4000;
    publish('completed', { input_tokens: 30, output_tokens: 8, cost_usd: 0.2 });
    publish('completed'); publish('working');
    assert.deepEqual(emitted.map(e => e.revision), [1, 2, 3]);
    assert.equal(emitted[2].finishedAt - emitted[2].startedAt, 3000);
    assert.equal(emitted[2].usage.input_tokens, 30);
    assert.equal(emitted[1].usage.cost_usd, undefined);
});

test('ledger isolates task trees, ignores stale/duplicate snapshots and unions concurrent worker intervals', () => {
    const ledger = new TaskTelemetryLedger(); ledger.rootTaskId = 'root';
    const root = { taskId: 'root', agentId: 'orchestrator', runId: 'run', revision: 1,
        state: 'working', startedAt: 0, updatedAt: 0, usage: { input_tokens: 5 } };
    assert.equal(ledger.accept(root), true);
    const child = { taskId: 'child', agentId: 'worker', parentTaskId: 'root', runId: 'run', revision: 2,
        state: 'completed', startedAt: 1000, updatedAt: 4000, finishedAt: 4000,
        usage: { input_tokens: 10, output_tokens: 2, cost_usd: 0.1 } };
    assert.equal(ledger.accept(child), true);
    assert.equal(ledger.accept(child), false);
    assert.equal(ledger.accept({ ...child, revision: 1, state: 'working' }), false);
    assert.equal(ledger.accept({ ...child, taskId: 'other-session', parentTaskId: 'other', runId: 'other' }), false);
    assert.equal(ledger.accept({ ...child, taskId: 'parallel', startedAt: 2000, updatedAt: 5000, finishedAt: 5000 }), true);
    assert.equal(ledger.agents(5000).find(a => a.agentId === 'worker').elapsed_ms, 4000);
    assert.deepEqual(ledger.usage(), { input_tokens: 25, output_tokens: 4, total_tokens: 29, cost_usd: 0.2 });
    ledger.close('canceled', 6000);
    assert.equal(ledger.agents()[0].status, 'cancelled');
    assert.equal(ledger.agents()[1].status, 'online');
});
