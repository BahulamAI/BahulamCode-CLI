import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    createWorkbenchJournalTailer,
    describeWorkbenchAgent,
    probeWorkbenchAgentCard,
} from '../observer.mjs';
import { shouldUseRustWorkbenchTui } from '../session.mjs';

test('shouldUseRustWorkbenchTui defaults to Rust when TTY and binary available', () => {
    const tty = { isTTY: true };
    const noTty = { isTTY: false };
    assert.equal(shouldUseRustWorkbenchTui({ stdin: tty, stdout: tty, env: {}, available: () => true }), true);
    assert.equal(shouldUseRustWorkbenchTui({ stdin: tty, stdout: tty, env: {}, available: () => false }), false);
    assert.equal(shouldUseRustWorkbenchTui({ stdin: tty, stdout: tty, env: { BAHULAM_TUI: 'rust' }, available: () => false }), true);
    assert.equal(shouldUseRustWorkbenchTui({ stdin: tty, stdout: tty, env: { BAHULAM_TUI: 'ink' }, available: () => true }), false);
    assert.equal(shouldUseRustWorkbenchTui({ stdin: noTty, stdout: tty, env: {}, available: () => true }), false);
});

test('describeWorkbenchAgent formats orchestrator, standard worker, and compiled worker cleanly', () => {
    const orch = describeWorkbenchAgent(
        { id: 'orchestrator', workbench_mode: 'managed', routes: { managed: 'http://127.0.0.1:8778/.well-known/agent-card.json' } },
        { mode: 'managed' },
    );
    assert.equal(orch.parentId, 'main');
    assert.equal(orch.label, 'Orchestrator');
    assert.equal(orch.port, '8778');
    assert.match(orch.summary, /managed.*:8778.*A2A router/);

    const compiled = describeWorkbenchAgent(
        {
            id: 'repo-db',
            kind: 'repository',
            access: 'read-only',
            project_root: '/tmp/db-repo',
            agent_card_url: 'http://127.0.0.1:54321/.well-known/agent-card.json',
            compiled_worker: {
                definition_id: 'project.db-reviewer',
                definition_version: 2,
                definition_hash: 'abcdef1234567890',
            },
        },
        { card: { status: 'online', skills: ['database.review', 'schema.diff'] }, mode: 'local' },
    );
    assert.equal(compiled.parentId, 'orchestrator');
    assert.equal(compiled.isCompiled, true);
    assert.equal(compiled.label, 'project.db-reviewer@v2');
    assert.match(compiled.summary, /compiled · ro · :54321 · 2 skills/);
});

test('probeWorkbenchAgentCard extracts skills, capabilities, and compiled spec hash', async () => {
    const card = await probeWorkbenchAgentCard('http://127.0.0.1:54321/.well-known/agent-card.json', {
        fetchImpl: async () => ({
            ok: true,
            async json() {
                return {
                    name: 'Database Reviewer',
                    supportedInterfaces: [{ protocolBinding: 'jsonrpc' }],
                    skills: [{ id: 'database.review', name: 'Database Review' }],
                    capabilities: {
                        streaming: true,
                        extensions: ['bahulam:agent-spec-sha256:deadbeef1234'],
                    },
                };
            },
        }),
    });
    assert.equal(card.ok, true);
    assert.equal(card.status, 'online');
    assert.deepEqual(card.skills, ['Database Review']);
    assert.equal(card.compiledHash, 'deadbeef1234');

    const rejected = await probeWorkbenchAgentCard('https://example.com/.well-known/agent-card.json');
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, 'unverified');
});

test('createWorkbenchJournalTailer skips pre-existing lines and tails newly appended events', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-journal-'));
    try {
        const file = path.join(dir, '1700000000000-11111111-1111-1111-1111-111111111111.jsonl');
        fs.writeFileSync(file, `${JSON.stringify({ kind: 'old.event', agentId: 'orchestrator' })}\n`);
        const received = [];
        const tailer = createWorkbenchJournalTailer({
            journalDir: dir,
            onEvent: ev => received.push(ev),
            pollMs: 60_000,
            seedExisting: true,
        });
        try {
            tailer.poll();
            assert.equal(received.length, 0);

            fs.appendFileSync(file, `${JSON.stringify({ kind: 'handoff.sent', agentId: 'orchestrator', targetWorkerId: 'repo-1' })}\n`);
            fs.appendFileSync(file, `${JSON.stringify({ kind: 'tool.started', agentId: 'repo-1', tool: 'read_file' })}\n`);
            tailer.poll();

            assert.equal(received.length, 2);
            assert.equal(received[0].kind, 'handoff.sent');
            assert.equal(received[1].tool, 'read_file');
        } finally {
            tailer.stop();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
