import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cmds-'));
process.env.BAHULAM_HOME = path.join(dir, 'home');

const { workbenchRepoAdd, workbenchRepoList, workbenchRepoUpdate, workbenchRepoRemove, workbenchStatus } = await import('../workbench-commands.mjs');

const registryPath = path.join(process.env.BAHULAM_HOME, 'factory', 'agent-registry.json');
const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-proj-'));

test('workbench repo add|list|update|remove renders AC-16 rows', () => {
    const added = workbenchRepoAdd({ root: projectRoot, registryPath });
    assert.equal(added.kind, 'repository');
    assert.equal(added.root_kind, 'repository');
    assert.equal(added.access, 'read-write');
    assert.ok(added.sandbox_id === null);
    assert.ok('sandbox_id' in added);

    const listed = workbenchRepoList({ registryPath });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, added.id);

    workbenchRepoUpdate({ registryPath, byId: added.id, patch: { access: 'read-only' } });
    const updated = workbenchRepoList({ registryPath })[0];
    assert.equal(updated.access, 'read-only');

    assert.equal(workbenchRepoRemove({ registryPath, byId: added.id }).removedCount, 1);
    assert.equal(workbenchRepoList({ registryPath }).length, 0);
});

test('workbench repo add is idempotent per project hash', () => {
    const first = workbenchRepoAdd({ root: projectRoot, registryPath });
    const second = workbenchRepoAdd({ root: projectRoot, registryPath, access: 'read-only' });
    assert.equal(first.id, second.id);
    assert.equal(workbenchRepoList({ registryPath }).length, 1);
    workbenchRepoRemove({ registryPath, byId: first.id });
});

test('workbench repo adds a documentation root as read-only', () => {
    const docRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-docs-'));
    const row = workbenchRepoAdd({ root: docRoot, registryPath, rootKind: 'documentation' });
    assert.equal(row.root_kind, 'documentation');
    assert.equal(row.access, 'read-only');
    workbenchRepoRemove({ registryPath, byId: row.id });
});

test('workbench status reports health_last_verified per row (results only)', async () => {
    workbenchRepoAdd({ root: projectRoot, registryPath });
    const probe = async url => ({ ok: true, httpStatus: 200, skills: [{ id: 'x', name: 'X' }] });
    const status = await workbenchStatus({ registryPath, probe });
    assert.equal(status.total, status.rows.length);
    const repo = status.rows.find(row => row.kind === 'repository');
    assert.equal(repo.healthy, true);
    assert.ok(repo.health_last_verified);
    assert.equal(status.healthy, 1);
    const probeDown = async () => ({ ok: false, httpStatus: 404, error: 'stopped' });
    const down = await workbenchStatus({ registryPath, probe: probeDown });
    assert.equal(down.healthy, 0);
    assert.equal(down.rows.find(row => row.kind === 'repository').healthy, false);
    workbenchRepoRemove({ registryPath, byProjectHash: repo.project_hash });
});