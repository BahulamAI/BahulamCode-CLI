/** Keep the persistent workstation catalog separate from a session's inventory. */
export function selectSessionRegistry(repos, registry) {
    const hashes = new Set(repos.map(repo => repo.hash));
    return registry.filter(row => row.id === 'orchestrator'
        || (row.kind === 'repository' && hashes.has(row.project_hash)));
}

/** A caller may narrow the registered destinations, never supply new routes. */
export function resolveWorkerScope(workerIds, registry, mode = 'local') {
    if (workerIds === undefined) return null; // Legacy explicit send/delegate commands.
    if (!Array.isArray(workerIds) || !workerIds.length || workerIds.length > 256
        || workerIds.some(id => typeof id !== 'string' || !id || id.length > 160)
        || new Set(workerIds).size !== workerIds.length) {
        throw new Error('Invalid Workbench session worker inventory.');
    }
    return workerIds.map(id => {
        const row = registry.find(item => item.id === id && item.kind === 'repository');
        const endpoint = row?.routes?.[mode] || row?.agent_card_url;
        if (!row?.project_root || !endpoint) throw new Error(`Workbench session worker is not registered: ${id}`);
        return { agent_id: row.id, root: row.project_root, endpoint };
    });
}

export function scopedWorkerForEndpoint(workers, endpoint) {
    const normalize = value => { try { return new URL(value).href.replace(/\/$/, ''); } catch { return null; } };
    const target = normalize(endpoint);
    return target ? workers.find(worker => normalize(worker.endpoint) === target) : null;
}
