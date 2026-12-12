import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, apply } from '../../tui/lib/store.mjs';
import { viewForStage } from '../../tui/render/view-router.mjs';
import { renderView } from '../../tui/index.mjs';

function feed(store, kind, fields) {
    apply(store, { kind, ...fields });
}

test('discovery events drive the workbench-setup view (v0)', () => {
    const store = createStore();
    store.discovery.active = true;
    assert.equal(viewForStage(store), '0', 'active discovery routes to v0');

    feed(store, 'W_repo_discovered', { name: 'csv-tools', root: '/r/csv-tools', hash: 'h1' });
    feed(store, 'W_repo_discovered', { name: 'notes-api', root: '/r/notes-api', hash: 'h2' });
    feed(store, 'W_agent_registered', { agent_slug: 'orchestrator', port: 8777 });
    feed(store, 'W_agent_started', { agent_slug: 'worker', port: 38679, repo: 'csv-tools' });
    feed(store, 'W_agent_started', { agent_slug: 'worker', port: 27861, repo: 'notes-api' });
    feed(store, 'W_sandbox_ready', { agent_slug: 'orchestrator', port: 8777, ok: true });
    feed(store, 'W_sandbox_ready', { agent_slug: 'worker', port: 38679, ok: true });
    feed(store, 'W_sandbox_ready', { agent_slug: 'worker', port: 27861, ok: true });
    feed(store, 'W_discovery_complete', { repos_found: 2, agents_started: 3, orchestrator_port: 8777, all_healthy: true });

    assert.equal(store.discovery.repos.length, 2, 'two repos discovered');
    assert.equal(store.discovery.agents.length, 3, 'three agents (1 orch + 2 workers)');
    assert.equal(store.discovery.complete, true);
    assert.equal(store.discovery.status, 'ready');

    const lines = renderView('0', store, { cols: 100, rows: 30, ansi: false });
    const text = lines.join('\n');
    assert.match(text, /csv-tools/);
    assert.match(text, /notes-api/);
    assert.match(text, /orchestrator/);
    assert.match(text, /Sandbox ready/);
    assert.match(text, /Ready/);
});

test('discovery view renders "scanning" before any events', () => {
    const store = createStore();
    store.discovery.active = true;
    const lines = renderView('0', store, { cols: 100, rows: 30, ansi: false });
    assert.match(lines.join('\n'), /Scanning for repositories/);
});