import path from 'node:path';
import { projectHash } from '../core/paths.mjs';
import { repoAgentPort } from '../factory/setup.mjs';
import { probeAgentCard } from './agent-boot.mjs';
import {
    buildOrchestratorRow, buildRepositoryRow, loadAgentRegistry, writeAgentRegistry,
    upsertRegistryRow, updateRegistryRow, removeRegistryRow, emitRegistryRows,
    REGISTRY_SCHEMA, ORCHESTRATOR_ID, defaultRegistryPath,
} from './registry.mjs';
import { publishRecord, RECORDS } from './bus-bridge.mjs';

/**
 * `workbench repo` / `workbench status` command handlers (AC-16/AC-17).
 * The terminal verb surface + dispatch lives in the cli-loop shard; these are
 * the pure handlers it calls. All mutations are registry-only and idempotent;
 * every mutation re-emits the affected B_registry_row record (GAP-02).
 */

function resolvePath(target) {
    const resolved = path.resolve(target);
    return resolved;
}

/** workbench repo add — idempotent upsert of one repository row. */
export function workbenchRepoAdd({
    root, registryPath = defaultRegistryPath(), host = '127.0.0.1',
    rootKind = 'repository', access = null, slug = 'worker', port = null,
}) {
    const projectRoot = resolvePath(root);
    const hash = projectHash(projectRoot);
    const endpointPort = port ?? repoAgentPort(hash);
    const row = buildRepositoryRow({
        id: `repo-${hash}`,
        projectRoot,
        projectHash: hash,
        endpoint: `http://${host}:${endpointPort}/.well-known/agent-card.json`,
        agentSlug: slug,
        rootKind,
        access,
        sandboxId: null,
    });
    const registry = loadAgentRegistry(registryPath);
    upsertRegistryRow(registry, row);
    writeAgentRegistry(registry, registryPath);
    emitRegistryRows(registry, r => r.id === row.id);
    publishRecord(RECORDS.B_REGISTRY_ROW, { ...row });
    return row;
}

/** workbench repo list — registered rows (orchestrator + repository). */
export function workbenchRepoList({ registryPath = defaultRegistryPath(), kind = null } = {}) {
    const registry = loadAgentRegistry(registryPath);
    const rows = kind ? registry.agents.filter(row => row.kind === kind) : registry.agents;
    emitRegistryRows(registry);
    return rows;
}

/** workbench repo update — patch rows matching a project hash / id. */
export function workbenchRepoUpdate({ registryPath = defaultRegistryPath(), byProjectHash = null, byId = null, patch = {} }) {
    if (!byId && !byProjectHash) throw new Error('workbench repo update requires a project hash or row id.');
    if (typeof patch !== 'object' || patch === null || 'id' in patch) {
        throw new Error('Invalid repo update patch: row id cannot change.');
    }
    const { registry, touched } = updateRegistryRow(registryPath, row => (
        byId ? row.id === byId : (row.kind === 'repository' && row.project_hash === byProjectHash)
    ), row => patch);
    if (touched) {
        writeAgentRegistry(registry, registryPath);
        emitRegistryRows(registry);
    }
    return { touched };
}

/** workbench repo remove — remove rows matching a project hash / id. */
export function workbenchRepoRemove({ registryPath = defaultRegistryPath(), byProjectHash = null, byId = null }) {
    if (!byId && !byProjectHash) throw new Error('workbench repo remove requires a project hash or row id.');
    const { registry, removed } = removeRegistryRow(registryPath, row => (
        byId ? row.id === byId : (row.kind === 'repository' && row.project_hash === byProjectHash)
    ));
    if (removed.length) writeAgentRegistry(registry, registryPath);
    return { removedCount: removed.length };
}

/**
 * workbench status (AC-17): probe every registered agent card and report
 * B.health_last_verified per row; never probes non-loopback endpoints.
 */
export async function workbenchStatus({ registryPath = defaultRegistryPath(), timeoutMs = 5_000, probe = probeAgentCard } = {}) {
    const registry = loadAgentRegistry(registryPath);
    const rows = [];
    let healthy = 0;
    for (const row of registry.agents) {
        const cardUrl = row.agent_card_url ?? '';
        const loopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]|::1)(:\d+)?\//.test(cardUrl);
        const acceptableKinds = row.kind === 'orchestrator' || row.kind === 'repository';
        const healthNow = new Date().toISOString();
        if (!cardUrl || !loopback || !acceptableKinds) {
            rows.push({ ...row, health_last_verified: null, healthy: false, probeError: 'non-loopback or non-agent endpoint: skipped' });
            continue;
        }
        const card = cardUrl.endsWith('/.well-known/agent-card.json') ? await probe(cardUrl, { timeoutMs }) : { ok: false, error: 'not an agent card endpoint' };
        const next = { ...row, health_last_verified: healthNow, healthy: card.ok, agentCardSkills: card.skills?.length ?? null, probeError: card.error ?? null };
        if (card.ok) healthy += 1;
        rows.push(next);
    }
    if (rows.length) {
        registry.agents = rows.map(({ healthy: _h, probeError: _e, agentCardSkills: _s, ...row }) => row);
        writeAgentRegistry(registry, registryPath);
        emitRegistryRows(registry);
    }
    return { rows, total: rows.length, healthy, schema: REGISTRY_SCHEMA };
}

/** Rebuild the single orchestrator row (used by setup; idempotent). */
export function ensureOrchestratorRow({ registryPath = defaultRegistryPath(), host = '127.0.0.1', port = 8777 } = {}) {
    const registry = loadAgentRegistry(registryPath);
    const had = registry.agents.some(row => [ORCHESTRATOR_ID, 'workbench-orchestrator'].includes(row.id));
    upsertRegistryRow(registry, buildOrchestratorRow({ host, port }), { match: row => [ORCHESTRATOR_ID, 'workbench-orchestrator'].includes(row.id) });
    return { had, registry };
}