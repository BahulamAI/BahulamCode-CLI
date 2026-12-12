import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../../tui/lib/store.mjs';
import { renderView } from '../../tui/index.mjs';
import { feedRegEvents, applyTurn, shiftView, extractAnswer } from '../session.mjs';

const REPOS = [
  { name: 'csv-tools', hash: 'f0fd66770d28cb41' },
  { name: 'notes-api', hash: '72a750f50db1dbf1' },
];

const REGISTRY = [
  { id: 'orchestrator', kind: 'orchestrator', agent_slug: 'orchestrator', agent_card_url: 'http://127.0.0.1:8777/card', root_kind: 'standalone', access: 'read-write' },
  { id: 'repo-f0fd', kind: 'repository', agent_slug: 'worker', agent_card_url: 'http://127.0.0.1:38679/card', project_hash: 'f0fd66770d28cb41', project_root: '/x/csv-tools', root_kind: 'repository', access: 'read-write' },
  { id: 'repo-72a7', kind: 'repository', agent_slug: 'worker', agent_card_url: 'http://127.0.0.1:27861/card', project_hash: '72a750f50db1dbf1', project_root: '/x/notes-api', root_kind: 'repository', access: 'read-write' },
];

test('feedRegEvents keys workers by repo name (no collision)', () => {
  const store = createStore();
  feedRegEvents(store, REGISTRY, REPOS);
  assert.equal(store.agents.size, 3);
  assert.ok(store.agents.has('orchestrator'));
  assert.ok(store.agents.has('csv-tools'));
  assert.ok(store.agents.has('notes-api'));
});

test('applyTurn populates run + A2A messages + answer', () => {
  const store = createStore();
  applyTurn(store, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools' });
  assert.equal(store.userMessages.length, 1);
  assert.equal(store.messages.size, 1);
  assert.ok(store.run);
  assert.equal(store.run.terminal_reason, 'success');
  assert.equal(store.run.session_answer, 'Hi');
  assert.equal(store.run.task_summary, 'csv-tools: say hi');
});

test('V7 renders the synthesized answer', () => {
  const store = createStore();
  applyTurn(store, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools' });
  const lines = renderView('7', store, { cols: 100, rows: 30, ansi: false });
  const text = lines.join('\n');
  assert.match(text, /Answer/);
  assert.match(text, /Hi/);
});

test('V2 topology renders the three agents', () => {
  const store = createStore();
  feedRegEvents(store, REGISTRY, REPOS);
  const lines = renderView('2', store, { cols: 100, rows: 30, ansi: false });
  const text = lines.join('\n');
  assert.match(text, /orchestrator/);
  assert.match(text, /csv-tools/);
  assert.match(text, /notes-api/);
});

test('shiftView cycles 0..7 in both directions', () => {
  assert.equal(shiftView('3', 1), '4');
  assert.equal(shiftView('3', -1), '2');
  assert.equal(shiftView('7', 1), '0');
  assert.equal(shiftView('0', -1), '7');
});

test('extractAnswer strips the delegate wrapper', () => {
  assert.equal(extractAnswer('A2A task abc (completed):\nHi'), 'Hi');
  assert.equal(extractAnswer('plain answer'), 'plain answer');
  assert.equal(extractAnswer('A2A task abc\nHi\nmore'), 'Hi\nmore');
  // delegate hops twice: client→orchestrator→worker → double-wrapped
  assert.equal(extractAnswer('A2A task outer (completed):\nA2A task inner (done):\nHi'), 'Hi');
  assert.equal(extractAnswer('A2A error: task x failed: boom'), 'A2A error: task x failed: boom');
});

test('applyTurn marks failure via terminalReason', () => {
  const store = createStore();
  applyTurn(store, { task: 'x', answer: 'A2A error: failed', repoName: 'r', terminalReason: 'fail' });
  assert.equal(store.run.terminal_reason, 'fail');
  assert.equal(store.run.exit_code, 1);
});