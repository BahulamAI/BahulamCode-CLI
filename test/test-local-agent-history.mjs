import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalAgent } from '../src/core/local-agent.mjs';

test('A2A history callback retains the actual Code tool exchanges without changing REPL history ownership', async () => {
    const prior = [{ role: 'user', content: 'Propose options' }, { role: 'assistant', content: 'A: plugins. B: routes.' }];
    let saved;
    const agent = new LocalAgent({ apiKey: 'fixture', toolExecutor: {
        execute: async () => ({ success: true, output: 'repository evidence' }),
    }, onHistory: messages => { saved = structuredClone(messages); } });
    let calls = 0;
    agent._callLLM = async (_system, messages) => {
        assert.ok(saved.some(m => m.content === 'do A and B'), 'current instruction is checkpointed before inference');
        assert.equal(messages.filter(m => m.content === 'A: plugins. B: routes.').length, 1);
        return ++calls === 1
            ? { content: [{ type: 'tool_use', id: 'read', name: 'read_file', input: { path: 'file.txt' } }], stopReason: 'tool_use' }
            : { content: [{ type: 'text', text: 'Both implemented.' }], stopReason: 'end_turn' };
    };
    for await (const _ of agent.execute('do A and B', {}, prior)) {}
    assert.equal(prior.length, 2, 'REPL still owns appending to its input history');
    assert.equal(saved.filter(m => m.content === 'do A and B').length, 1);
    assert.ok(saved.some(m => m.content?.some?.(b => b.type === 'tool_use' && b.id === 'read')));
    assert.ok(saved.some(m => m.content?.some?.(b => b.type === 'tool_result' && b.content === 'repository evidence')));
    assert.equal(saved.at(-1).content[0].text, 'Both implemented.');
});

test('A2A persists the shared context reducer checkpoint, not the pre-compaction history', async () => {
    let saved;
    const agent = new LocalAgent({ apiKey: 'fixture', toolExecutor: {}, onHistory: messages => { saved = structuredClone(messages); } });
    agent._reduceContext = async function* (messages) {
        yield { type: 'summarize', data: { summary: 'A: plugins. B: routes.' } };
        return { messages: [{ role: 'user', content: 'Earlier context: A: plugins. B: routes.' }, messages.at(-1)] };
    };
    agent._callLLM = async () => ({ content: [{ type: 'text', text: 'Done.' }], stopReason: 'end_turn' });
    for await (const _ of agent.execute('do A and B', {}, [{ role: 'user', content: 'old large context' }])) {}
    assert.equal(saved.length, 3);
    assert.equal(saved[0].content, 'Earlier context: A: plugins. B: routes.');
    assert.ok(!saved.some(m => m.content === 'old large context'));
});
