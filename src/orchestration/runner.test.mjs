import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnswerAccumulator, runGraph } from './runner.mjs';
import { compileSingleAgentGraph } from './graph.mjs';

test('fallback answer keeps the final model reply after tool turns', () => {
  const answer = createAnswerAccumulator();
  answer.feed({ type: 'content', data: { text: 'I will inspect the files.' } });
  answer.feed({ type: 'tool_call', data: { tool: 'shell' } });
  answer.feed({ type: 'tool_done', data: { tool: 'shell' } });
  answer.feed({ type: 'content', data: { text: 'Headers: id, name, score.' } });
  answer.feed({ type: 'content', data: { text: 'Rows: 5.' } });
  assert.equal(answer.text(), 'Headers: id, name, score.\nRows: 5.');
});

test('fallback retains narration when a tool turn has no later text', () => {
  const answer = createAnswerAccumulator();
  answer.feed({ type: 'content_partial', data: { text: 'Inspecting ' } });
  answer.feed({ type: 'content_partial', data: { text: 'now.' } });
  answer.feed({ type: 'tool_call', data: { tool: 'shell' } });
  assert.equal(answer.text(), 'Inspecting now.');
});

test('an error event fails the agent run even if a completion event follows', async () => {
  const graph = compileSingleAgentGraph({ slug: 'fixture-agent', tools: [] });
  const run = runGraph(graph, {}, {
    toolExecutor: {},
    sessionSubstrate: async function* () {
      yield { type: 'error', data: { message: 'Gateway returned 401' } };
      yield { type: 'complete', data: { final_response: 'Unexpected success' } };
    },
  }, { substrate: 'session' });
  const events = [];
  for await (const event of run) events.push(event);
  assert.equal(events.at(-1).data.status, 'failed');
  assert.equal(events.at(-1).data.output, 'Gateway returned 401');
});
