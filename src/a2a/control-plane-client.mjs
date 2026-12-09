/**
 * PRD-122(d) test HTTP adapter for `createManagedRuntime` (managed-runtime.mjs).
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

const EVENT_KIND = { started: 'task.accepted', completed: 'task.completed', failed: 'task.failed' };

function controlPlaneUrl() {
    return (process.env.BAHULAM_CONTROL_PLANE_URL || 'http://127.0.0.1:8165').replace(/\/+$/, '');
}

async function post(path, body) {
    const { token } = new BahulamAuth().loadCredentials();
    if (!token) throw new Error('Sign in with the local Bahulam CLI before using --control-plane.');
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const response = await fetch(`${controlPlaneUrl()}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await response.text();
    if (!response.ok) throw new Error(`Control Plane ${path} returned ${response.status}: ${text}`);
    return text ? JSON.parse(text) : {};
}

export function createControlPlaneHttpAdapter() {
    return {
        async registerRuntime(identity) {
            return post('/v1/agent-runtime/register', {
                agent_id: identity.agentId,
                process_instance_id: identity.processInstanceId,
                role: identity.role,
                agent_card_url: identity.agentCardUrl,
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
            };
        },

        async authorizeDelegation({ parent, workerId, instructionDigest, operation }) {
            const result = await post('/v1/agent-runtime/delegations', {
                parent_run_id: parent.runId,
                parent_task_id: parent.taskId,
                parent_attempt_id: parent.attemptId,
                worker_id: workerId,
                instruction_digest: instructionDigest,
                operation: operation ?? null,
            });
            return { authorized: result.authorized, workerId: result.worker_id, dispatchRef: result.dispatch_ref };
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
            });
            return { recorded: result.recorded };
        },
    };
}

/** Demo-only helper: create the dispatch record a real dispatcher would create before sending an A2A task. */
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
