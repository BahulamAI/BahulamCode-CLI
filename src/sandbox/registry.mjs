import fs from 'node:fs';
import path from 'node:path';
import { bahulamHome } from '../core/paths.mjs';
import { publishRecord, RECORDS } from './bus-bridge.mjs';

/**
 * Agent-registry row surface (interface-lock registry-row/v1, bahulam.a2a.
 * registry/v1) + this cycle's AC-3/AC-16 extensions:
 *
 *   base row: { id, kind (orchestrator|repository), agent_slug,
 *               agent_card_url, runtime ("host-process"),
 *               transport ("A2A JSON-RPC") }
 *   extensions: access (present per row, AC-16), root_kind ∈ { repository,
 *               standalone, documentation } (AC-16), sandbox_id (AC-3:
 *               exactly ONE session sandbox per agent), project_root +
 *               project_hash (repository rows only), mode-specific `routes`
 *               and the active `workbench_mode`, plus status/health fields
 *               (host_pid, started_at, health_last_verified).
 *
 * The registry is NOT a durable system-of-record (Q3=A in-memory demo
 * semantics): rows are idempotent per repo, endpoint collisions are
 * detected, and updates are atomic (tmp+rename, 0600).
 */

export const RUNTIME_VALUE = 'host-process';
export const TRANSPORT_VALUE = 'A2A JSON-RPC';
export const ROOT_KINDS = Object.freeze(['repository', 'standalone', 'documentation']);
export const ACCESS_VALUES = Object.freeze(['read-only', 'read-write']);
export const REGISTRY_SCHEMA = 'bahulam.a2a.registry/v1';
export const ORCHESTRATOR_ID = 'orchestrator';

export function defaultRegistryPath() {
    return path.join(bahulamHome(), 'factory', 'agent-registry.json');
}

/** Fill the AC-16 extensions for a row (post-tag rows lack access/root_kind). */
export function normalizeRegistryRow(row, defaults = {}) {
    if (!row || typeof row !== 'object') throw new Error('Registry rows must be objects.');
    const kind = row.kind;
    if (kind !== 'orchestrator' && kind !== 'repository') {
        throw new Error(`Invalid registry row kind: ${JSON.stringify(kind)}`);
    }
    const rootKind = row.root_kind ?? defaults.rootKind ?? (kind === 'orchestrator' ? 'standalone' : 'repository');
    if (!ROOT_KINDS.includes(rootKind)) {
        throw new Error(`Invalid root_kind: ${JSON.stringify(rootKind)}`);
    }
    const access = row.access ?? defaults.access ?? defaultAccessFor(rootKind);
    if (!ACCESS_VALUES.includes(access)) {
        throw new Error(`Invalid access: ${JSON.stringify(access)}`);
    }
    return {
        ...defaults.base ?? {},
        ...row,
        runtime: row.runtime ?? RUNTIME_VALUE,
        transport: row.transport ?? TRANSPORT_VALUE,
        root_kind: rootKind,
        access,
        sandbox_id: row.sandbox_id ?? null,
    };
}

export function defaultAccessFor(rootKind) {
    return rootKind === 'documentation' ? 'read-only' : 'read-write';
}

/** Orchestrator registry row (locked row shape). */
export function buildOrchestratorRow({ host = '127.0.0.1', port = 8777, extra = {} } = {}) {
    return normalizeRegistryRow({
        id: ORCHESTRATOR_ID,
        kind: 'orchestrator',
        agent_slug: 'orchestrator',
        agent_card_url: `http://${host}:${port}/.well-known/agent-card.json`,
        ...extra,
    }, { rootKind: 'standalone' });
}

/** Repository registry row (AC-16 root-kind + access + project pins). */
export function buildRepositoryRow({
    id, projectRoot, projectHash, endpoint, agentSlug = 'worker',
    rootKind = 'repository', access = null, sandboxId = null, extra = {},
}) {
    if (!id || !projectRoot || !projectHash || !endpoint) {
        throw new Error('Repository registry rows require id, projectRoot, projectHash and endpoint.');
    }
    return normalizeRegistryRow({
        id: String(id),
        kind: 'repository',
        agent_slug: agentSlug,
        agent_card_url: String(endpoint),
        project_root: projectRoot,
        project_hash: String(projectHash),
        sandbox_id: sandboxId,
        ...extra,
    }, { rootKind, access });
}

export function loadAgentRegistry(registryPath = defaultRegistryPath()) {
    let outer;
    try { outer = JSON.parse(fs.readFileSync(registryPath, 'utf8')); }
    catch (error) {
        if (error.code === 'ENOENT') return { schema: REGISTRY_SCHEMA, agents: [] };
        throw error;
    }
    if (!outer || !Array.isArray(outer.agents)) {
        throw new Error(`Invalid A2A registry: agents must be an array (${registryPath})`);
    }
    return { ...outer, schema: REGISTRY_SCHEMA, agents: outer.agents.map(row => normalizeRegistryRow(row)) };
}

export function writeAgentRegistry(registry, registryPath = defaultRegistryPath()) {
    const content = `${JSON.stringify(registry, null, 2)}\n`;
    fs.mkdirSync(path.dirname(registryPath), { recursive: true, mode: 0o700 });
    const tmp = `${registryPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, registryPath);
    return content;
}

/** Emit a B_registry_row record per registry row (GAP-02). */
export function emitRegistryRows(registry, selector = () => true) {
    for (const row of registry.agents) {
        if (selector(row)) {
            publishRecord(RECORDS.B_REGISTRY_ROW, {
                id: row.id,
                kind: row.kind,
                agent_slug: row.agent_slug,
                agent_card_url: row.agent_card_url,
                runtime: row.runtime,
                transport: row.transport,
                root_kind: row.root_kind,
                access: row.access,
                sandbox_id: row.sandbox_id,
                project_root: row.project_root ?? null,
                project_hash: row.project_hash ?? null,
                host_pid: row.host_pid ?? null,
                started_at: row.started_at ?? null,
                health_last_verified: row.health_last_verified ?? null,
            });
        }
    }
}

/** Idempotent upsert with endpoint collision detection (registry semantics). */
export function upsertRegistryRow(registry, incoming, { match = row => row.id === incoming.id } = {}) {
    const others = registry.agents.filter(row => !match(row));
    const incomingRoutes = new Set([incoming.agent_card_url, ...Object.values(incoming.routes || {})].filter(Boolean));
    const collision = others.find(row => [row.agent_card_url, ...Object.values(row.routes || {})].some(url => incomingRoutes.has(url)));
    if (collision) {
        const endpoint = [collision.agent_card_url, ...Object.values(collision.routes || {})].find(url => incomingRoutes.has(url));
        throw new Error(`Repository A2A route collision: ${endpoint} is already assigned to ${collision.id}. Choose a different port or update that registry entry.`);
    }
    registry.agents = [...others, normalizeRegistryRow(incoming)]
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return registry;
}

export function updateRegistryRow(registryPath, matcher, updater) {
    const registry = loadAgentRegistry(registryPath);
    let touched = 0;
    registry.agents = registry.agents.map(row => {
        if (!matcher(row)) return row;
        touched += 1;
        return normalizeRegistryRow({ ...row, ...updater(row) });
    });
    return { registry, touched };
}

export function removeRegistryRow(registryPath, matcher) {
    const registry = loadAgentRegistry(registryPath);
    const kept = [];
    const removed = [];
    for (const row of registry.agents) {
        if (matcher(row)) removed.push(row);
        else kept.push(row);
    }
    registry.agents = kept;
    return { registry, removed };
}
