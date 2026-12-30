import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { bahulamHome, projectHash } from '../core/paths.mjs';
import { compileInstalledAgent, loadCompiledAgent, writeCompiledAgent } from '../agents/agent-spec-local.mjs';
import { agentCardUrl, probeAgentCard, spawnServeProcess } from '../sandbox/agent-boot.mjs';
import { buildOrchestratorRow, buildRepositoryRow, loadAgentRegistry, upsertRegistryRow, writeAgentRegistry } from '../sandbox/registry.mjs';
import { readWorkbenchPeerToken } from './peer-auth.mjs';
import { createRunJournal } from './run-journal.mjs';
import { workbenchCardUrl, withWorkbenchRoutes } from './workbench-routes.mjs';

export async function withCompiledInitLock(run) {
    const directory = path.join(bahulamHome(), 'factory');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, 'compiled-init.lock');
    let lock;
    try {
        lock = await fs.open(file, 'wx', 0o600);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw new Error('Another compiled Workbench init is using this profile. If a previous init crashed, verify it stopped before removing ' + file);
    }
    try {
        return await run();
    } finally {
        await lock.close();
        await fs.unlink(file);
    }
}

export async function prepareCompiledWorker({ cwd, source, approvedIds, dryRun, orchestrator = false, agentId, approvedSource, workbench }) {
    const candidate = await compileInstalledAgent({ cwd, source, approvedIds, dryRun: true, scopeKind: orchestrator ? 'workbench' : 'project',
        agentId, approvedSource, workbench });
    const { spec } = await loadCompiledAgent({ json: candidate.json, approvedIds, cwd });
    const active = loadAgentRegistry().agents.find(row => row.id === (orchestrator ? 'orchestrator' : 'repo-' + spec.scope.id))?.compiled_worker;
    if (active?.definition_id === candidate.agentId && active.definition_hash !== candidate.definitionHash
        && candidate.definitionVersion <= active.definition_version) {
        throw new Error('Increment metadata.version before replacing the active compiled definition.');
    }
    return dryRun ? candidate : { ...await writeCompiledAgent({ cwd, candidate }), effectiveTools: spec.tools.allow, access: spec.execution.access };
}

async function lifecycle(cardUrl, action, instance) {
    const url = new URL(cardUrl);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) return null;
    const token = readWorkbenchPeerToken();
    if (!token) return null;
    try {
        const response = await fetch(new URL('/_bahulam/workbench/' + action, url), {
            method: action === 'retire' ? 'POST' : 'GET',
            headers: { 'X-Bahulam-Workbench-Peer': token, ...(instance ? { 'X-Bahulam-Worker-Instance': instance } : {}) },
            redirect: 'error',
            signal: AbortSignal.timeout(1000),
        });
        if (!response.ok) return null;
        return action === 'retire' ? true : await response.json();
    } catch {
        return null;
    }
}

export async function probeProfileAgent(url) {
    const card = await probeAgentCard(url);
    if (!card.ok || await lifecycle(url, 'ready')) return card;
    return { ...card, ok: false, error: 'The listener does not belong to this Workbench profile.' };
}

function ephemeralPort() {
    return new Promise((resolve, reject) => {
        const reservation = createServer();
        reservation.once('error', reject);
        reservation.listen(0, '127.0.0.1', () => {
            const { port } = reservation.address();
            reservation.close(error => error ? reject(error) : resolve(port));
        });
    });
}

async function waitForWorker(url, child, { instance, definitionHash }) {
    const deadline = Date.now() + 15000;
    let spawnError = null;
    const onError = error => { spawnError = error; };
    child.once('error', onError);
    try {
        while (!spawnError && Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
            const ready = await lifecycle(url, 'ready');
            if (ready?.instance === instance && ready.definitionHash === definitionHash) return;
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        throw spawnError || new Error('Replacement compiled worker failed to become ready at ' + url);
    } finally {
        child.removeListener('error', onError);
    }
}

/** Start the candidate before publishing its route. The old worker can still serve while it starts. */
export async function activateCompiledWorker({ setup, candidate, approvedIds, orchestrator = false }) {
    const { projectRoot, projectHash, registryPath } = setup;
    const id = orchestrator ? 'orchestrator' : 'repo-' + projectHash;
    const previous = loadAgentRegistry(registryPath).agents.find(row => row.id === id);
    const active = previous?.compiled_worker;
    const oldUrl = previous?.routes?.local || previous?.agent_card_url;
    if (oldUrl && !active && (await probeAgentCard(oldUrl)).ok) {
        throw new Error(orchestrator ? 'Choose a separate Workbench profile and free port, or stop its existing orchestrator.'
            : 'Stop the existing legacy worker for this root before activating a compiled definition.');
    }
    const oldIdentity = oldUrl && active ? await lifecycle(oldUrl, 'ready') : null;
    const ownsOldWorker = Boolean(active?.instance && oldIdentity?.instance === active.instance);
    if (active && !ownsOldWorker && oldUrl && (await probeAgentCard(oldUrl)).ok) {
        throw new Error('The previous route is occupied by a worker whose ownership could not be confirmed.');
    }
    if (ownsOldWorker && oldIdentity.definitionHash === candidate.definitionHash) {
        return { action: 'reused', pid: previous.host_pid, route: oldUrl, definitionHash: candidate.definitionHash };
    }
    const instance = randomUUID();
    const port = orchestrator && !ownsOldWorker ? setup.orchestratorPort : await ephemeralPort();
    const url = agentCardUrl({ port });
    const child = spawnServeProcess({
        agentSpec: candidate.artifact, port, cwd: orchestrator ? bahulamHome() : projectRoot, detached: true,
        args: ['--local', '--workbench-instance', instance, ...approvedIds.flatMap(tool => ['--approve-tool', tool])],
    });
    try {
        await waitForWorker(url, child.child, { instance, definitionHash: candidate.definitionHash });
        const card = await probeAgentCard(url);
        if (!card.ok || !card.local || !card.capabilities?.extensions?.includes('bahulam:agent-spec-sha256:' + candidate.definitionHash)) {
            throw new Error('Replacement worker did not publish the expected compiled Agent Card.');
        }
        const registry = loadAgentRegistry(registryPath);
        const current = registry.agents.find(row => row.id === id);
        if (current?.compiled_worker?.instance !== active?.instance) {
            throw new Error('The active worker changed during initialization. Retry with the updated registry.');
        }
        const routes = { ...(current?.routes || {}), local: url };
        const extra = { routes, workbench_mode: 'local', host_pid: child.pid, started_at: new Date().toISOString(),
            compiled_worker: { instance, artifact: candidate.artifact, definition_id: candidate.agentId,
                definition_version: candidate.definitionVersion, definition_hash: candidate.definitionHash,
                effective_tools: candidate.effectiveTools, ...(orchestrator ? {
                    bootstrap_port: active?.bootstrap_port ?? setup.orchestratorPort,
                } : {}) } };
        if (!orchestrator) routes.managed ??= workbenchCardUrl('127.0.0.1', setup.managedAgentPort);
        const row = orchestrator ? buildOrchestratorRow({ port, extra }) : buildRepositoryRow({
            id, projectHash, projectRoot, endpoint: url, access: candidate.access, agentSlug: candidate.agentId, extra,
        });
        upsertRegistryRow(registry, withWorkbenchRoutes(row, 'local'));
        writeAgentRegistry(registry, registryPath);
        createRunJournal(id, 'local')('agent.definition.activated', {
            definitionId: candidate.agentId, definitionVersion: candidate.definitionVersion, definitionHash: candidate.definitionHash,
            approvedTools: candidate.effectiveTools, approvalBasis: candidate.approvalBasis || 'explicit-local-init', instance, route: url,
            previousDefinitionHash: active?.definition_hash,
        });
    } catch (error) {
        if (child.pid && child.child.exitCode === null && child.child.signalCode === null) child.child.kill();
        throw error;
    }

    const replaced = ownsOldWorker;
    const retired = replaced ? await lifecycle(oldUrl, 'retire', active.instance) : null;
    if (replaced && !retired) process.stderr.write('The new worker is active, but the previous worker did not acknowledge retirement at ' + oldUrl + '\n');
    return { action: replaced ? 'replaced' : 'started', pid: child.pid, route: url, definitionHash: candidate.definitionHash,
        ...(replaced ? { previousRoute: oldUrl, previousWorkerRetired: Boolean(retired) } : {}) };
}

/** Default Local init may reopen recorded approvals, but never recompiles authored changes. */
export function recordedCompiledProfile(cwd) {
    const rows = loadAgentRegistry().agents;
    const worker = rows.find(row => row.kind === 'repository' && row.id === 'repo-' + projectHash(cwd))?.compiled_worker;
    if (!worker) return null;
    return { worker, orchestrator: rows.find(row => row.id === 'orchestrator')?.compiled_worker };
}

export async function loadRecordedCandidate(record, cwd) {
    if (!Array.isArray(record.effective_tools)) {
        throw new Error('This registration predates recorded Local approvals. Reinitialize using the explicit source and tool approvals.');
    }
    const { spec } = await loadCompiledAgent({ artifact: record.artifact, approvedIds: record.effective_tools, cwd });
    if (spec.metadata.id !== record.definition_id || spec.metadata.version !== record.definition_version
        || spec.definitionHash !== record.definition_hash) {
        throw new Error('Recorded approval does not match the compiled artifact');
    }
    return { artifact: record.artifact, agentId: record.definition_id, definitionVersion: record.definition_version,
        definitionHash: record.definition_hash, effectiveTools: spec.tools.allow, access: spec.execution.access, approvalBasis: 'recorded-local-init' };
}
