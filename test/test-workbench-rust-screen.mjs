import assert from 'node:assert/strict';
import { createRustWorkbenchScreen } from '../src/workbench/rust-screen.mjs';

const sent = [];
let hostOptions;
let onExit;
const registry = [
    {
        id: 'orchestrator',
        kind: 'orchestrator',
        workbench_mode: 'local',
        agent_card_url: 'http://127.0.0.1:8777/.well-known/agent-card.json',
    },
    {
        id: 'repo-hash-a',
        kind: 'repository',
        project_hash: 'hash-a',
        project_root: '/tmp/repo-a',
        access: 'read-write',
        agent_card_url: 'http://127.0.0.1:29025/.well-known/agent-card.json',
    },
    {
        id: 'repo-compiled-db',
        kind: 'repository',
        project_hash: 'hash-db',
        project_root: '/tmp/db-repo',
        access: 'read-only',
        agent_card_url: 'http://127.0.0.1:54321/.well-known/agent-card.json',
        compiled_worker: {
            definition_id: 'project.db-reviewer',
            definition_version: 1,
            definition_hash: 'abc123def456',
        },
    },
];

const screen = createRustWorkbenchScreen({
    onMessage: async (text, onStatus, _signal, hooks) => {
        onStatus('repo-a: delegating via orchestrator…');
        hooks?.onToolEvent?.({
            marker: 'tool_call',
            detail: JSON.stringify({ call_id: 'call-1', tool: 'read_file' }),
            workerId: 'repo-hash-a',
        });
        hooks?.onToolEvent?.({
            marker: 'tool_done',
            detail: JSON.stringify({ call_id: 'call-1', tool: 'read_file', success: true, duration_ms: 42 }),
            workerId: 'repo-hash-a',
        });
        hooks?.onUsage?.({ input_tokens: 400, output_tokens: 120, cost_usd: 0.0012, model: 'claude-sonnet' });
        return { ok: true, answer: `Done: ${text}` };
    },
    repos: [{ root: '/tmp/repo-a', name: 'repo-a', hash: 'hash-a' }],
    workersByHash: new Map([['hash-a', registry[1]]]),
    workersByName: new Map([['repo-a', registry[1]]]),
    registry,
    mode: 'local',
    orchestrator: registry[0],
    stdin: { isTTY: true },
    stdout: { isTTY: true },
    env: { BAHULAM_TUI: 'rust' },
    available: () => true,
    readRegistry: () => registry,
    readLogs: () => [{ time: '2026-12-30T15:00:00Z', agentId: 'orchestrator', kind: 'handoff.sent', targetWorkerId: 'repo-hash-a' }],
    probeCard: async url => ({ ok: true, status: 'online', url, skills: ['review'], capabilities: ['streaming'] }),
    hostFactory: options => {
        hostOptions = options;
        onExit = options.onExit;
        return { send: event => { sent.push(event); }, close() { onExit({ code: 0 }); } };
    },
});

assert.equal(hostOptions.mode, 'workbench');
assert.equal(sent[0].type, 'session_started');
assert.equal(sent[0].data.product, 'workbench');
assert.ok(sent.some(event => event.type === 'session_state' && event.data.model_mode === 'Local'));
assert.ok(sent.some(event => event.type === 'command_catalog' && event.data.commands.some(c => c.name === '/agents')));
assert.ok(sent.some(event => event.type === 'agent_spawned' && event.agent_id === 'orchestrator' && event.parent_agent_id === 'main'));
assert.ok(sent.some(event => event.type === 'agent_spawned' && event.agent_id === 'repo-hash-a' && event.parent_agent_id === 'orchestrator'));
assert.ok(sent.some(event => event.type === 'agent_spawned' && event.agent_id === 'repo-compiled-db' && event.data.type === 'project.db-reviewer@v1'));
assert.ok(sent.some(event => event.type === 'plan_updated' && event.data.items.some(item => item.includes('project.db-reviewer@v1'))));

// Slash commands produce CLI-style command_result cards.
hostOptions.onCommand({ type: 'run_slash', data: { name: '/agents', args: [] } });
await new Promise(resolve => setImmediate(resolve));
assert.ok(sent.some(event => event.type === 'command_result' && event.data.name === '/agents' && event.data.result.includes('project.db-reviewer@v1')));

hostOptions.onCommand({ type: 'prompt', data: { text: '/logs' } });
await new Promise(resolve => setImmediate(resolve));
assert.ok(sent.some(event => event.type === 'command_result' && event.data.name === '/logs' && event.data.result.includes('handoff.sent')));

// Journal events drive child specialist agents under their owning worker.
screen.handleJournalEvent({
    kind: 'subagent.started',
    agentId: 'repo-compiled-db',
    subagentRunId: 'spec-run-1',
    subagent: 'db-specialist',
});
assert.ok(sent.some(event => event.type === 'agent_spawned' && event.agent_id === 'spec-run-1' && event.parent_agent_id === 'repo-compiled-db'));

screen.handleJournalEvent({
    kind: 'subagent.completed',
    agentId: 'repo-compiled-db',
    subagentRunId: 'spec-run-1',
    summary: 'Schema verified.',
});
assert.ok(sent.some(event => event.type === 'agent_finished' && event.agent_id === 'spec-run-1' && event.data.ok === true));

// Prompts emit tool lifecycle, usage_update (global + per_agent), message_end, and turn_ended.
hostOptions.onCommand({ type: 'prompt', data: { text: '@repo-a inspect the project' } });
await new Promise(resolve => setImmediate(resolve));
assert.ok(sent.some(event => event.type === 'turn_started' && event.data.text === '@repo-a inspect the project'));
assert.ok(sent.some(event => event.type === 'tool_started' && event.agent_id === 'repo-hash-a' && event.data.tool_id === 'call-1'));
assert.ok(sent.some(event => event.type === 'tool_finished' && event.agent_id === 'repo-hash-a' && event.data.ok === true));
assert.ok(sent.some(event => event.type === 'usage_update' && event.data.input_tokens === 400 && event.data.per_agent?.['repo-hash-a']?.total_tokens === 520));
assert.ok(sent.some(event => event.type === 'message_end' && event.data.text === 'Done: @repo-a inspect the project'));
assert.ok(sent.some(event => event.type === 'turn_ended' && event.data.ok === true));

screen.close();
await screen.done;
console.log('Workbench Rust TUI adapter test passed.');
