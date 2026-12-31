import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveWorkbenchTask } from '../task-routing.mjs';

const portal = { id: 'portal', project_hash: 'portal-hash' };
const edge = { id: 'edge', project_hash: 'edge-hash' };
const context = {
    repos: [{ name: 'OneAdmin-Portal', hash: 'portal-hash' }, { name: 'oneadmin-edge-connector', hash: 'edge-hash' }],
    workersByName: new Map([['OneAdmin-Portal', portal], ['oneadmin-edge-connector', edge]]),
    workersByHash: new Map([['portal-hash', portal], ['edge-hash', edge]]),
};
test('untargeted tasks go to the orchestrator without forcing the first repository', () => {
    const result = resolveWorkbenchTask('explain the edge connector', context);
    assert.equal(result.worker, null);
    assert.equal(result.task, 'explain the edge connector');
});
test('explicit repository and hash targets retain their worker selection', () => {
    for (const target of ['oneadmin-edge-connector', 'edge-hash']) {
        const result = resolveWorkbenchTask(`@${target} explain the connector`, context);
        assert.equal(result.worker, edge);
        assert.equal(result.task, 'explain the connector');
    }
});
test('an unknown explicit target fails rather than selecting Portal', () => {
    const result = resolveWorkbenchTask('@missing explain', context);
    assert.match(result.error, /Unknown repo/);
    assert.equal(result.worker, undefined);
});
