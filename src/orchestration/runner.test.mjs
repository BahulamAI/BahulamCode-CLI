import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnswerAccumulator } from './runner.mjs';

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
