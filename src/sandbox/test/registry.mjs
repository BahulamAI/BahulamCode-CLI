import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    buildOrchestratorRow, buildRepositoryRow, normalizeRegistryRow,
    loadAgentRegistry, writeAgentRegistry, upsertRegistryRow,
    updateRegistryRow, removeRegistryRow, ROOT_KINDS, ACCESS_VALUES,
} from '../registry.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'registry-test-'));

test('registry row shape carries the locked base + AC-3/AC-16 extensions', () => {
    const repo = buildRepositoryRow({
        id: 'repo-abc', projectRoot: '/tmp/proj', projectHash: 'abc', endpoint: 'http://127.0.0.1:20123/.well-known/agent-card.json',
    });
    for (const key of ['id', 'kind', 'agent_slug', 'agent_card_url', 'runtime', 'transport']) assert.ok(key in repo);
    for (const key of ['sandbox_id', 'access', 'root_kind', 'project_root', 'project_hash']) assert.ok(key in repo);
    assert.equal(repo.runtime, 'host-process');
    assert.equal(repo.transport, 'A2A JSON-RPC');
    assert.equal(repo.access, 'read-write');
    assert.equal(repo.root_kind, 'repository');
    assert.equal(repo.sandbox_id, null);

    const orch = buildOrchestratorRow({ port: 8777 });
    assert.equal(orch.kind, 'orchestrator');
    assert.equal(orch.root_kind, 'standalone');
    assert.equal(orch.access, 'read-write');
    assert.equal(orch.agent_card_url, 'http://127.0.0.1:8777/.well-known/agent-card.json');

    const docs = buildRepositoryRow({ id: 'd', projectRoot: '/tmp/d', projectHash: 'd', endpoint: 'http://127.0.0.1:1/.well-known/agent-card.json', rootKind: 'documentation' });
    assert.equal(docs.access, 'read-only');
});

test('normalizeRegistryRow upgrades post-tag rows and rejects bad enums', () => {
    const old = normalizeRegistryRow({ id: 'o', kind: 'orchestrator', agent_slug: 'o', agent_card_url: 'http://127.0.0.1:8777/x' });
    assert.equal(old.access, 'read-write');
    assert.equal(old.root_kind, 'standalone');
    assert.equal(old.sandbox_id, null);
    assert.throws(() => normalizeRegistryRow({ id: 'x', kind: 'repo' }), /Invalid registry row kind/);
    assert.throws(() => normalizeRegistryRow({ id: 'x', kind: 'repository', root_kind: 'nope' }), /Invalid root_kind/);
    assert.ok(ROOT_KINDS.includes('standalone'));
    assert.ok(ACCESS_VALUES.includes('read-only'));
});

test('registry persistence is atomic and normalizing (0600)', () => {
    const dir = tmp();
    const file = path.join(dir, 'agent-registry.json');
    const registry = { schema: 'bahulam.a2a.registry/v1', agents: [buildOrchestratorRow()] };
    writeAgentRegistry(registry, file);
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);
    const loaded = loadAgentRegistry(file);
    assert.equal(loaded.agents.length, 1);
    assert.equal(loaded.agents[0].id, 'orchestrator');
    assert.deepEqual(loadAgentRegistry(path.join(dir, 'missing.json')).agents, []);
});

test('upsertRegistryRow is idempotent per id and detects endpoint collisions', () => {
    const registry = { schema: 'bahulam.a2a.registry/v1', agents: [] };
    const row = buildRepositoryRow({ id: 'repo-1', projectRoot: '/p', projectHash: '1', endpoint: 'http://127.0.0.1:9/.well-known/agent-card.json' });
    upsertRegistryRow(registry, row);
    upsertRegistryRow(registry, { ...row, access: 'read-only' });
    assert.equal(registry.agents.length, 1);
    assert.equal(registry.agents[0].access, 'read-only');
    const clash = buildRepositoryRow({ id: 'repo-2', projectRoot: '/p2', projectHash: '2', endpoint: 'http://127.0.0.1:9/.well-known/agent-card.json' });
    assert.throws(() => upsertRegistryRow(registry, clash), /port collision/);
});

test('update/remove mutators are matcher-driven and normalize rows', () => {
    const dir = tmp();
    const file = path.join(dir, 'agent-registry.json');
    writeAgentRegistry({
        schema: 'bahulam.a2a.registry/v1',
        agents: [buildOrchestratorRow(), buildRepositoryRow({ id: 'repo-a', projectRoot: '/a', projectHash: 'a', endpoint: 'http://127.0.0.1:20/.well-known/agent-card.json' })],
    }, file);
    const { registry, touched } = updateRegistryRow(file, row => row.id === 'repo-a', () => ({ sandbox_id: 'sb-1' }));
    assert.equal(touched, 1);
    assert.equal(registry.agents.find(r => r.id === 'repo-a').sandbox_id, 'sb-1');
    const removed = removeRegistryRow(file, row => row.id === 'repo-a');
    assert.equal(removed.removed.length, 1);
    assert.equal(removed.registry.agents.length, 1);
});