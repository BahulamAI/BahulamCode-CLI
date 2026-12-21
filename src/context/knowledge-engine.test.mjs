import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectRetriever, DEFAULT_KNOWLEDGE_ENGINE_VERSION } from './knowledge-engine.mjs';
import { ContextRetriever } from './retriever.mjs';

test('omission and explicit V1 return fresh legacy retrievers', () => {
    const root = process.cwd();
    const legacy = new ContextRetriever(root);
    const implicit = createProjectRetriever(root);
    const explicit = createProjectRetriever(root, 'v1');

    assert.equal(DEFAULT_KNOWLEDGE_ENGINE_VERSION, 'v1');
    assert.equal(implicit.constructor, ContextRetriever);
    assert.equal(explicit.constructor, ContextRetriever);
    assert.notEqual(implicit, explicit);
    assert.deepEqual(implicit, legacy);
    assert.deepEqual(explicit, legacy);
});

test('version rejection happens before the project root is used', () => {
    const invalidRoot = Symbol('invalid project root');
    assert.throws(() => createProjectRetriever(invalidRoot, 'v2'), {
        code: 'ERR_KNOWLEDGE_ENGINE_UNAVAILABLE',
    });
    for (const version of ['', null, false, 1, {}, ' v1', 'V1', 'v3']) {
        assert.throws(() => createProjectRetriever(invalidRoot, version), {
            code: 'ERR_KNOWLEDGE_ENGINE_UNSUPPORTED',
        });
    }
});
