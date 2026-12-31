import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TaskState } from '@a2a-js/sdk';
import { createStore } from '../../tui/lib/store.mjs';
import { renderView, formatUsageMeter } from '../../tui/index.mjs';
import { summarizeA2AResult } from '../../tools/remote-trigger.mjs';
import { feedRegEvents, applyTurn, shiftView, extractAnswer } from '../session.mjs';

// AC-13: `applyTurn` no longer mints a run id implicitly. These tests exercise the
// OFFLINE/local path, where the local store owns the identity, so each call passes one
// explicitly -- which is exactly the visibility the removed default was hiding.
let localRunSeq = 0;
const localRunId = () => `local-run-${++localRunSeq}`;
import { VIEW_NAMES, VIEW_HELP_LINES } from '../../tui/lib/view-labels.mjs';

const REPOS = [
  { name: 'csv-tools', hash: 'f0fd66770d28cb41' },
  { name: 'notes-api', hash: '72a750f50db1dbf1' },
];

const REGISTRY = [
  { id: 'orchestrator', kind: 'orchestrator', agent_slug: 'orchestrator', agent_card_url: 'http://127.0.0.1:8777/card', root_kind: 'standalone', access: 'read-write' },
  { id: 'repo-f0fd', kind: 'repository', agent_slug: 'worker', agent_card_url: 'http://127.0.0.1:38679/card', project_hash: 'f0fd66770d28cb41', project_root: '/x/csv-tools', root_kind: 'repository', access: 'read-write' },
  { id: 'repo-72a7', kind: 'repository', agent_slug: 'worker', agent_card_url: 'http://127.0.0.1:27861/card', project_hash: '72a750f50db1dbf1', project_root: '/x/notes-api', root_kind: 'repository', access: 'read-write' },
];

test('view headers and help use descriptive names while preserving numeric shortcuts', () => {
  const store = createStore();
  for (const [key, title] of Object.entries(VIEW_NAMES)) {
    const header = renderView(key, store, { cols: 100, rows: 30, ansi: false })[0];
    assert.match(header, new RegExp(title));
    assert.doesNotMatch(header, /:: V[0-8]/);
    assert.ok(VIEW_HELP_LINES.some(line => line.includes(`${key} ${title}`)));
  }
});

test('feedRegEvents keys workers by repo name (no collision)', () => {
  const store = createStore();
  feedRegEvents(store, REGISTRY, REPOS);
  assert.equal(store.agents.size, 3);
  assert.ok(store.agents.has('orchestrator'));
  assert.ok(store.agents.has('csv-tools'));
  assert.ok(store.agents.has('notes-api'));
});

test('feedRegEvents only includes workers discovered in this session', () => {
  const store = createStore();
  feedRegEvents(store, REGISTRY, [REPOS[0]]);
  assert.deepEqual([...store.agents.keys()], ['orchestrator', 'csv-tools']);
});

test('applyTurn populates run + A2A messages + answer', () => {
  const store = createStore();
  applyTurn(store, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools' , runId: localRunId() });
  assert.equal(store.userMessages.length, 1);
  assert.equal(store.messages.size, 1);
  assert.ok(store.run);
  assert.equal(store.run.terminal_reason, 'success');
  assert.equal(store.run.session_answer, 'Hi');
  assert.equal(store.run.task_summary, 'csv-tools: say hi');
});

test('V7 renders the synthesized answer', () => {
  const store = createStore();
  applyTurn(store, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools' , runId: localRunId() });
  const lines = renderView('7', store, { cols: 100, rows: 30, ansi: false });
  const text = lines.join('\n');
  assert.match(text, /Answer/);
  assert.match(text, /Hi/);
});

test('V7 preserves a long answer across wrapped lines for the scrollable session pane', () => {
  const store = createStore();
  const answer = 'alpha '.repeat(40) + '\n' + 'omega '.repeat(40);
  applyTurn(store, { task: 'review', answer, repoName: 'csv-tools' , runId: localRunId() });
  const lines = renderView('7', store, { cols: 50, rows: 200, ansi: false, shell: true });
  const displayed = lines.join('\n');
  assert.match(displayed, /alpha/);
  assert.match(displayed, /omega/);
  assert.equal((displayed.match(/alpha/g) || []).length, 40);
  assert.equal((displayed.match(/omega/g) || []).length, 40);
  assert.doesNotMatch(displayed, /Cost \/ Model/);
});

test('V2 topology renders the three agents', () => {
  const store = createStore();
  feedRegEvents(store, REGISTRY, REPOS);
  const lines = renderView('2', store, { cols: 100, rows: 30, ansi: false });
  const text = lines.join('\n');
  assert.match(text, /orchestrator/);
  assert.match(text, /csv-tools/);
  assert.match(text, /notes-api/);
  assert.match(text, /orchestrator → csv-tools/);
  assert.match(text, /orchestrator → notes-api/);
});

test('shiftView cycles 0..8 in both directions', () => {
  assert.equal(shiftView('3', 1), '4');
  assert.equal(shiftView('3', -1), '2');
  assert.equal(shiftView('8', 1), '0');
  assert.equal(shiftView('0', -1), '8');
});

test('view 8 shows the applied event log', () => {
  const store = createStore();
  applyTurn(store, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools' , runId: localRunId() });
  const text = renderView('8', store, { cols: 100, rows: 40, ansi: false }).join('\n');
  assert.match(text, /Plain Log/);
  assert.match(text, /RUN|A2A|USER/);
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
  applyTurn(store, { task: 'x', answer: 'A2A error: failed', repoName: 'r', terminalReason: 'fail' , runId: localRunId() });
  assert.equal(store.run.terminal_reason, 'fail');
  assert.equal(store.run.exit_code, 1);
});

test('summarizeA2AResult preserves artifact metadata.usage across the A2A hop', () => {
  const usage = { input_tokens: 18700, output_tokens: 4, cost_usd: 0.0026, model: 'deepseek/deepseek-chat-v3-0324' };
  const result = {
    task: {
      id: 'task-1',
      status: { state: TaskState.TASK_STATE_COMPLETED },
      artifacts: [{
        artifactId: 'a1',
        name: 'Result',
        parts: [{ content: { $case: 'text', value: 'hi' }, mediaType: 'text/plain' }],
        metadata: { usage, tool_calls: 3 },
        extensions: [],
      }],
    },
  };
  const summary = summarizeA2AResult(result, TaskState);
  assert.match(summary.text, /hi/);
  assert.deepEqual(summary.usage, usage);
  assert.equal(summary.toolCalls, 3);
});

test('summarizeA2AResult returns null usage when nothing was attached', () => {
  const result = {
    task: {
      id: 'task-2',
      status: { state: TaskState.TASK_STATE_COMPLETED },
      artifacts: [{ artifactId: 'a2', name: 'Result', parts: [{ content: { $case: 'text', value: 'ok' }, mediaType: 'text/plain' }], extensions: [] }],
    },
  };
  const summary = summarizeA2AResult(result, TaskState);
  assert.match(summary.text, /ok/);
  assert.equal(summary.usage, null);
  assert.equal(summary.toolCalls, null);
});

test('reported worker tool calls reach V3 and cumulative per-agent stats', () => {
  const store = createStore();
  feedRegEvents(store, REGISTRY, REPOS);
  applyTurn(store, { task: 'list files', answer: 'listed', repoName: 'csv-tools', toolCalls: 2 , runId: localRunId() });
  assert.equal(store.agents.get('csv-tools').stats.calls, 2);
  const runText = renderView('3', store, { cols: 100, rows: 30, ansi: false }).join('\n');
  assert.match(runText, /calls=2/);
  assert.match(runText, /csv-tools\s+SENT 0 RCV 0 CALLS 2/);
  applyTurn(store, { task: 'read file', answer: 'read', repoName: 'csv-tools', toolCalls: 3 , runId: localRunId() });
  assert.equal(store.agents.get('csv-tools').stats.calls, 5);
  assert.match(renderView('3', store, { cols: 100, rows: 30, ansi: false }).join('\n'), /calls=5/);
  assert.match(renderView('7', store, { cols: 100, rows: 30, ansi: false }).join('\n'), /csv-tools\s+SENT 0 RCV 0 CALLS 5/);
});

test('applyTurn persists usage on the run record', () => {
  const usage = { input_tokens: 18700, output_tokens: 4, cost_usd: 0.0026, model: 'deepseek/deepseek-chat-v3-0324' };
  const store = createStore();
  applyTurn(store, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools', usage , runId: localRunId() });
  assert.deepEqual(store.run.usage, usage);
});

test('applyTurn omits usage from the run record when absent', () => {
  const store = createStore();
  applyTurn(store, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools' , runId: localRunId() });
  assert.equal(store.run.usage, undefined);
});

test('V7 renders the cost/model-usage meter line', () => {
  const store = createStore();
  applyTurn(store, {
    task: 'say hi', answer: 'Hi', repoName: 'csv-tools',
    usage: { input_tokens: 18700, output_tokens: 4, cost_usd: 0.0026, model: 'deepseek/deepseek-chat-v3-0324' },
    runId: localRunId(),
  });
  const text = renderView('7', store, { cols: 100, rows: 30, ansi: false }).join('\n');
  assert.match(text, /Cost \/ Model\s+18\.7K in · 4 out · \$0\.0026 · deepseek\/deepseek-chat-v3-0324/);
});

test('V7 omits the cost meter when usage is absent or zeroed', () => {
  const empty = createStore();
  applyTurn(empty, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools' , runId: localRunId() });
  const emptyText = renderView('7', empty, { cols: 100, rows: 30, ansi: false }).join('\n');
  assert.doesNotMatch(emptyText, /Cost \/ Model/);

  const zeroed = createStore();
  applyTurn(zeroed, { task: 'say hi', answer: 'Hi', repoName: 'csv-tools', usage: { input_tokens: 0, output_tokens: 0 } , runId: localRunId() });
  const zeroedText = renderView('7', zeroed, { cols: 100, rows: 30, ansi: false }).join('\n');
  assert.doesNotMatch(zeroedText, /Cost \/ Model/);
});

test('formatUsageMeter matches the Rust TUI style and is null-safe', () => {
  assert.equal(formatUsageMeter(null), null);
  assert.equal(formatUsageMeter(undefined), null);
  assert.equal(formatUsageMeter({}), null);
  assert.equal(
    formatUsageMeter({ input_tokens: 18700, output_tokens: 4, cost_usd: 0.0026, model: 'deepseek/deepseek-chat-v3-0324' }),
    '18.7K in · 4 out · $0.0026 · deepseek/deepseek-chat-v3-0324',
  );
  assert.equal(formatUsageMeter({ input_tokens: 1500000, output_tokens: 56 }), '1.5M in · 56 out');
});
