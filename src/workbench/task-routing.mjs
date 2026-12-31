/** Only explicit @repo input pins a worker; ordinary tasks belong to the orchestrator. */
export function resolveWorkbenchTask(text, { repos, workersByHash, workersByName }) {
    const target = text.match(/^@(\S+)\s+([\s\S]+)$/);
    if (!target) return { task: text, worker: null, repoName: 'Workbench orchestrator' };
    const worker = workersByName.get(target[1]) ?? workersByHash.get(target[1]);
    if (!worker) return { error: `Unknown repo "${target[1]}" — known: ${[...workersByName.keys()].join(', ') || '(none)'}` };
    return {
        task: target[2].trim(), worker,
        repoName: repos.find(repo => repo.hash === worker.project_hash)?.name
            ?? worker.compiled_worker?.definition_id ?? worker.id,
    };
}
