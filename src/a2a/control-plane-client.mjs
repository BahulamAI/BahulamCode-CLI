/**
 * Local/demo HTTP adapter for the managed A2A runtime and Workbench registry.
 *
 * Translates the in-process managed-runtime interface (camelCase) to the
 * Control Plane's demo-tier `/v1/agent-runtime/*` endpoints (snake_case),
 * per PRD-122(d) §3. Holds no policy of its own; it only moves field names
 * across the wire.
 *
 * Authenticates with the same Bahulam login token `serve --local` already
 * uses for the Gateway (BahulamAuth) — the Control Plane verifies it against
 * the backend's existing /internal/whoami, exactly as bahulam-gateway does.
 * No separate Control Plane credential. See
 * bahulam-control-plane/docs/workbench-agent-runtime-contract.md.
 */

import { registeredAgentSpec } from './managed-runtime.mjs';
import { BahulamAuth } from '../auth/bahulam-auth.mjs';
import { readWorkstationConfig } from '../factory/workstation-config.mjs';
import { createHash, randomUUID } from 'node:crypto';

const EVENT_KIND = { started: 'task.accepted', completed: 'task.completed', failed: 'task.failed' };

function controlPlaneUrl() {
    const saved = readWorkstationConfig().control_plane?.url;
    const raw = process.env.BAHULAM_CONTROL_PLANE_URL || saved || 'http://127.0.0.1:8165';
    const url = new URL(raw);
    const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
        throw new Error('Control Plane URL must use HTTPS, except for a loopback local development URL.');
    }
    if (url.username || url.password || url.search || url.hash) {
        throw new Error('Control Plane URL cannot contain credentials, query parameters, or a fragment.');
    }
    return url.toString().replace(/\/+$/, '');
}

async function request(method, path, body) {
    const { token } = new BahulamAuth().loadCredentials();
    if (!token) throw new Error('Managed Workbench requires a Bahulam login. Run `bahulam login`, or initialize with `bahulam workbench init --local` to use Local mode.');
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const baseUrl = controlPlaneUrl();
    let response;
    try {
        response = await fetch(`${baseUrl}${path}`, {
            method, headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10_000),
        });
    } catch (error) {
        throw new Error(`Cannot reach the Workbench Control Plane at ${baseUrl}. Start it or run \`bahulam workbench init --local\` to use Local mode. ${error.message}`);
    }
    if (!response.ok) throw new Error(`Control Plane ${path} returned HTTP ${response.status}.`);
    return response.json();
}

const post = (path, body) => request('POST', path, body);

export async function syncWorkbenchRoots(registry) {
    const roots = registry.agents
        .filter(row => row.kind === 'repository')
        .map(row => ({
            root_id: row.id,
            canonical_path: row.project_root,
            root_kind: row.root_kind,
            access: row.access,
            project_hash: row.project_hash ?? null,
            agent_id: row.id,
            ...(row.compiled_worker && { agent_spec: registeredAgentSpec(row.compiled_worker) }),
        }));
    if (roots.some(root => typeof root.canonical_path !== 'string' || !root.canonical_path)) {
        throw new Error('Every registered Workbench root needs a canonical local path before Control Plane sync.');
    }
    const result = await request('PUT', '/v1/agent-runtime/workbench', { roots });
    const expectedIds = roots.map(root => root.root_id).sort();
    const returnedIds = Array.isArray(result.root_ids) ? [...result.root_ids].sort() : [];
    if (result.registered !== true || !result.workbench_id
        || expectedIds.length !== returnedIds.length
        || expectedIds.some((rootId, index) => rootId !== returnedIds[index])) {
        throw new Error('Control Plane returned an invalid Workbench root-sync receipt.');
    }
    return { workbenchId: result.workbench_id, rootIds: result.root_ids };
}

export const stageManagedPatch = draft => post('/v1/agent-runtime/patches', draft);
export const getManagedPatch = id => request('GET', '/v1/agent-runtime/patches/' + id);
export const approveManagedPatch = (id, hash) =>
    post('/v1/agent-runtime/patches/' + id + '/approve', { patch_hash: hash });

export const stageManagedAgentSpec = draft => post('/v1/agent-runtime/agent-spec-proposals', draft);
export const getManagedAgentSpec = id => request('GET', '/v1/agent-runtime/agent-spec-proposals/' + id);
export const approveManagedAgentSpec = (id, hash) =>
    post('/v1/agent-runtime/agent-spec-proposals/' + id + '/approve', { definition_hash: hash });

export async function getWorkbenchInventory() {
    return request('GET', '/v1/agent-runtime/workbench');
}

export function createControlPlaneHttpAdapter() {
    return {
        async syncWorkbenchRoots(registry) {
            return syncWorkbenchRoots(registry);
        },

        async getWorkbenchInventory() {
            return getWorkbenchInventory();
        },

        async registerRuntime(identity) {
            return post('/v1/agent-runtime/register', {
                agent_id: identity.agentId,
                process_instance_id: identity.processInstanceId,
                role: identity.role,
                agent_card_url: identity.agentCardUrl,
                root_id: identity.rootId,
                status: identity.status,
                observed_at: identity.observedAt,
                capabilities: identity.capabilities,
                ...(identity.agentSpec && { agent_spec: identity.agentSpec }),
            });
        },

        async claimDispatch(request) {
            const result = await post(`/v1/agent-runtime/dispatches/${request.dispatchRef}/claim`, {
                agent_id: request.agentId,
                process_instance_id: request.processInstanceId,
                role: request.role,
                ...(request.agentSpec && { agent_spec: request.agentSpec }),
                agent_card_url: request.agentCardUrl,
                dispatch_ref: request.dispatchRef,
                a2a_task_id: request.a2aTaskId,
                instruction_digest: request.instructionDigest,
                worker_id: request.workerId ?? null,
                operation: request.operation ?? null,
            });
            return {
                authorized: result.authorized,
                agentId: result.agent_id,
                processInstanceId: result.process_instance_id,
                a2aTaskId: result.a2a_task_id,
                runId: result.run_id,
                taskId: result.task_id,
                attemptId: result.attempt_id,
                agentSpec: result.agent_spec,
            };
        },

        async authorizeDelegation({ parent, workerId, instructionDigest, operation, workerHandoff }) {
            const result = await post('/v1/agent-runtime/delegations', {
                parent_run_id: parent.runId,
                parent_task_id: parent.taskId,
                parent_attempt_id: parent.attemptId,
                parent_process_instance_id: parent.processInstanceId,
                ...(workerHandoff && { worker_handoff: true }),
                worker_id: workerId,
                instruction_digest: instructionDigest,
                operation: operation ?? null,
            });
            return { authorized: result.authorized, workerId: result.worker_id, dispatchRef: result.dispatch_ref };
        },

        stageAgentSpec: stageManagedAgentSpec,
        stagePatch: stageManagedPatch,

        async recordEvent(event) {
            const result = await post('/v1/agent-runtime/events', {
                event_id: event.eventId,
                run_id: event.runId,
                task_id: event.taskId,
                attempt_id: event.attemptId,
                agent_id: event.agentId,
                process_instance_id: event.processInstanceId,
                a2a_task_id: event.a2aTaskId,
                kind: EVENT_KIND[event.type],
            });
            return { recorded: result.recorded };
        },
    };
}

/** Local/demo helper: create the initial dispatch before sending a managed A2A task. */
export async function createDispatch({ runId, taskId, attemptId, agentId, instructionDigest, workerId, operation }) {
    return post('/v1/agent-runtime/dispatches', {
        run_id: runId,
        task_id: taskId,
        attempt_id: attemptId,
        agent_id: agentId,
        instruction_digest: instructionDigest,
        worker_id: workerId ?? null,
        operation: operation ?? null,
    });
}

/** Create an authenticated Control Plane permit for a task entering the local orchestrator. */
export async function createManagedDispatch({ agentId, instruction, workerId, operation }) {
    if (typeof agentId !== 'string' || !agentId || typeof instruction !== 'string' || !instruction) {
        throw new Error('Managed dispatch requires an agent ID and instruction.');
    }
    const receipt = await createDispatch({
        runId: randomUUID(),
        taskId: randomUUID(),
        attemptId: randomUUID(),
        agentId,
        instructionDigest: createHash('sha256').update(instruction).digest('hex'),
        workerId,
        operation,
    });
    if (typeof receipt?.dispatch_ref !== 'string' || !receipt.dispatch_ref) {
        throw new Error('Control Plane returned an invalid dispatch receipt.');
    }
    return receipt.dispatch_ref;
}
