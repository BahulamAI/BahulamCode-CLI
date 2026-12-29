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

import { BahulamAuth } from '../auth/bahulam-auth.mjs';
import { readWorkstationConfig } from '../factory/workstation-config.mjs';
import { createHash } from 'node:crypto';

const EVENT_KIND = { started: 'task.accepted', completed: 'task.completed', failed: 'task.failed', progress: 'task.progress' };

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
            });
        },

        async claimDispatch(request) {
            const result = await post(`/v1/agent-runtime/dispatches/${request.dispatchRef}/claim`, {
                agent_id: request.agentId,
                process_instance_id: request.processInstanceId,
                role: request.role,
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
                reviewSpecialist: result.review_specialist,
            };
        },

        async authorizeDelegation({ parent, workerId, instructionDigest, operation, reviewSpecialist }) {
            const result = await post('/v1/agent-runtime/delegations', {
                parent_run_id: parent.runId,
                parent_task_id: parent.taskId,
                parent_attempt_id: parent.attemptId,
                worker_id: workerId,
                instruction_digest: instructionDigest,
                operation: operation ?? null,
                ...(reviewSpecialist || operation === 'review-resume' ? { parent_process_instance_id: parent.processInstanceId } : {}),
                ...(reviewSpecialist ? { review_specialist: reviewSpecialist } : {}),
            });
            return { authorized: result.authorized, workerId: result.worker_id, dispatchRef: result.dispatch_ref,
                reviewSpecialist: result.review_specialist };
        },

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
                ...(event.summary ? { summary: event.summary } : {}),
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

/**
 * AC-13 (CLI half): ask the Control Plane to OPEN the run and ISSUE its identifier.
 *
 * Managed mode must not name the run locally. The run id is what every other identifier
 * hangs off, so minting it client-side makes "server-issued" true of the task/attempt and
 * false of the run. The caller supplies the SCOPE (which workbench, what budget); the
 * server allocates the identity and commits the row. There is deliberately no `run_id`
 * parameter here — there is nothing for a caller to mint.
 */
export async function issueManagedRun({ workbenchId, budgetUsd, budgetTokens, deadlineHours }) {
    return post('/v1/managed/runs', {
        workbench_id: workbenchId,
        ...(budgetUsd === undefined ? {} : { budget_usd: budgetUsd }),
        ...(budgetTokens === undefined ? {} : { budget_tokens: budgetTokens }),
        ...(deadlineHours === undefined ? {} : { deadline_hours: deadlineHours }),
    });
}

/**
 * AC-13 (CLI half): ask the Control Plane to ISSUE the work identity.
 *
 * Managed mode must not decide `task_id`/`attempt_id` locally. A client-minted identity
 * can collide, can be reused across attempts, and cannot be trusted to describe work the
 * server actually accepted — which is exactly what "server-issued" is meant to exclude.
 * The server allocates and commits them; the caller only supplies the run it is working
 * on and the work itself.
 */
export async function issueManagedWork({
    runId,
    agentId,
    agentDefinitionId,
    definitionVersion,
    definitionHash,
    cardHash,
    workflowDefinitionId,
    workflowVersion,
    payloadSha256,
    instructionDigest,
    budgetUsd,
    budgetTokens,
    expiresInS,
}) {
    return post(`/v1/runs/${runId}/work`, {
        run_id: runId,
        agent_id: agentId,
        agent_definition_id: agentDefinitionId,
        definition_version: definitionVersion,
        definition_hash: definitionHash,
        card_hash: cardHash,
        workflow_definition_id: workflowDefinitionId,
        workflow_version: workflowVersion,
        payload_sha256: payloadSha256,
        instruction_digest: instructionDigest,
        ...(budgetUsd === undefined ? {} : { budget_usd: budgetUsd }),
        ...(budgetTokens === undefined ? {} : { budget_tokens: budgetTokens }),
        ...(expiresInS === undefined ? {} : { expires_in_s: expiresInS }),
    });
}

/**
 * Create an authenticated Control Plane permit for a task entering the local orchestrator.
 *
 * AC-13: EVERY identifier is the server's. In managed mode the run is opened by the
 * Control Plane (`POST /v1/managed/runs`) and the task/attempt/dispatch are issued
 * against it (`POST /v1/runs/{run_id}/work`). Nothing here is minted client-side.
 *
 * `runId` may be passed ONLY when the caller already holds a durable run (a replay of an
 * existing command, or a caller that opened the run itself). When it is absent, one is
 * issued — never generated locally.
 */
export async function createManagedDispatch({
    agentId,
    instruction,
    workerId,
    operation,
    runId,
    workbenchId,
    budgetUsd,
    budgetTokens,
    agentDefinition,
}) {
    if (typeof agentId !== 'string' || !agentId || typeof instruction !== 'string' || !instruction) {
        throw new Error('Managed dispatch requires an agent ID and instruction.');
    }
    let resolvedRunId = runId;
    if (typeof resolvedRunId !== 'string' || !resolvedRunId) {
        // No local mint: the Control Plane issues the run.
        if (typeof workbenchId !== 'string' || !workbenchId) {
            throw new Error(
                'Managed dispatch requires either an existing runId or the workbenchId to open a run on. The Control Plane issues run identifiers; they are never minted locally.',
            );
        }
        const issuedRun = await issueManagedRun({
            workbenchId,
            budgetUsd,
            budgetTokens,
        });
        resolvedRunId = issuedRun?.run_id;
        if (typeof resolvedRunId !== 'string' || !resolvedRunId) {
            throw new Error('Control Plane did not issue a run identifier.');
        }
    }
    const digest = createHash('sha256').update(instruction).digest('hex');
    const identity = await issueManagedWork({
        runId: resolvedRunId,
        agentId,
        agentDefinitionId: agentDefinition?.agentDefinitionId ?? agentId,
        definitionVersion: agentDefinition?.definitionVersion ?? 1,
        definitionHash: agentDefinition?.definitionHash ?? digest,
        cardHash: agentDefinition?.cardHash ?? digest,
        workflowDefinitionId: agentDefinition?.workflowDefinitionId ?? 'workbench-task',
        workflowVersion: agentDefinition?.workflowVersion ?? 1,
        payloadSha256: digest,
        instructionDigest: digest,
    });
    if (typeof identity?.dispatch_ref !== 'string' || !identity.dispatch_ref) {
        throw new Error('Control Plane returned an invalid dispatch receipt.');
    }
    return {
        dispatchRef: identity.dispatch_ref,
        runId: identity.run_id,
        taskId: identity.task_id,
        attemptId: identity.attempt_id,
        dispatchId: identity.dispatch_id,
    };
}
