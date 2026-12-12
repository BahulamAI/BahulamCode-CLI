import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../../tui/lib/store.mjs';
import { feedLiveToolEvent } from '../session.mjs';

test('feedLiveToolEvent: tool_call creates a call row without bumping agent CALLS', () => {
    const store = createStore();
    const result = feedLiveToolEvent(store, 'tool_call', JSON.stringify({ tool: 'shell', call_id: 'c1' }), 'csv-tools');
    assert.ok(result.text.includes('shell'));
    assert.ok(store.calls.has('c1'));
    assert.ok(store.calls.get('c1').start);
    // no agent stats were bumped (deliberately — to avoid double count)
    for (const [, agent] of store.agents) assert.equal(agent.stats?.calls ?? 0, 0);
});

test('feedLiveToolEvent: tool_done marks the call pass/fail', () => {
    const store = createStore();
    feedLiveToolEvent(store, 'tool_call', JSON.stringify({ tool: 'shell', call_id: 'c2' }), 'csv-tools');
    feedLiveToolEvent(store, 'tool_done', JSON.stringify({ tool: 'shell', call_id: 'c2', success: true, duration_ms: 42 }), 'csv-tools');
    assert.equal(store.calls.get('c2').result.status, 'pass');
    assert.equal(store.calls.get('c2').result.exit_code, 0);

    const store2 = createStore();
    feedLiveToolEvent(store2, 'tool_done', JSON.stringify({ tool: 'shell', call_id: 'c3', success: false }), 'csv-tools');
    assert.equal(store2.calls.get('c3').result.status, 'fail');
    assert.equal(store2.calls.get('c3').result.exit_code, 1);
});

test('feedLiveToolEvent: content returns a short status + unknown marker is null', () => {
    const store = createStore();
    assert.ok(feedLiveToolEvent(store, 'content', JSON.stringify({ text: 'hello world' }), 'csv-tools').text.includes('hello world'));
    assert.equal(feedLiveToolEvent(store, 'bogus', '{}', 'csv-tools'), null);
});

test('feedLiveToolEvent: tolerates malformed detail JSON', () => {
    const store = createStore();
    const result = feedLiveToolEvent(store, 'tool_call', 'not-json', 'csv-tools');
    assert.ok(result.text.includes('tool')); // falls back to 'tool'
});