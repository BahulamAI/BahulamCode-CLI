import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconstructStreamResult } from '../remote-trigger.mjs';

test('stream reconstruction does not duplicate artifacts already in final task', () => {
    const artifact = { artifactId: 'answer', parts: [{ text: 'done' }] };
    const result = reconstructStreamResult({
        finalTask: { id: 'task', status: { state: 3 }, artifacts: [artifact] },
        streamedArtifacts: [artifact, { artifactId: 'usage', metadata: { usage: { output_tokens: 1 } } }],
        lastState: 3,
    });
    assert.deepEqual(result.task.artifacts.map(a => a.artifactId), ['answer', 'usage']);
});
