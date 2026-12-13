import { createHash, randomUUID } from 'node:crypto';

const adapterMethods = ['registerRuntime', 'claimDispatch', 'authorizeDelegation', 'recordEvent'];
const isId = value => typeof value === 'string' && value.trim().length > 0;
const instructionHash = instruction => createHash('sha256').update(instruction).digest('hex');

/** Agent-side boundary. The adapter owns credentials, policy and durable storage. */
export function createManagedRuntime(adapter, entry, { capabilities = [] } = {}) {
    for (const method of adapterMethods) {
        if (typeof adapter?.[method] !== 'function') throw new Error(`Managed A2A adapter must implement ${method}.`);
    }

    const identity = Object.freeze({
        agentId: entry.id,
        processInstanceId: randomUUID(),
        // entry.kind is the *root* kind (repository/standalone/documentation/
        // orchestrator); agent_slug is the agent *role* (worker/orchestrator)
        // the registration contract actually expects.
        role: entry.agent_slug,
        rootId: entry.agent_slug === 'worker' ? entry.id : null,
        agentCardUrl: entry.agent_card_url,
        status: 'ready',
        observedAt: new Date().toISOString(),
        capabilities: [...new Set(capabilities.filter(value => typeof value === 'string'))],
    });

    return {
        async register() {
            const receipt = await invoke('registerRuntime', identity, 'Control Plane registration failed.');
            if (receipt?.registered !== true) throw new Error('Control Plane registration was rejected.');
            return identity;
        },

        async claim({ dispatchRef, taskId, instruction, workerId, operation }) {
            if (!isId(dispatchRef)) throw new Error('Managed A2A requires a Control Plane dispatch reference.');
            const receipt = await invoke('claimDispatch', {
                ...identity,
                dispatchRef,
                a2aTaskId: taskId,
                instructionDigest: instructionHash(instruction),
                workerId,
                operation,
            }, 'Control Plane dispatch verification failed.');
            if (receipt?.authorized !== true || receipt.agentId !== identity.agentId
                || receipt.processInstanceId !== identity.processInstanceId
                || receipt.a2aTaskId !== taskId || ![receipt.runId, receipt.taskId, receipt.attemptId].every(isId)) {
                throw new Error('Control Plane did not authorize this execution attempt.');
            }
            return Object.freeze({
                agentId: identity.agentId,
                processInstanceId: identity.processInstanceId,
                a2aTaskId: taskId,
                runId: receipt.runId,
                taskId: receipt.taskId,
                attemptId: receipt.attemptId,
            });
        },

        async authorizeDelegation(parent, workerId, instruction, operation) {
            const decision = await invoke('authorizeDelegation', {
                parent, workerId, instructionDigest: instructionHash(instruction), operation,
            }, 'Control Plane delegation authorization failed.');
            if (decision?.authorized !== true || decision.workerId !== workerId || !isId(decision.dispatchRef)) {
                throw new Error('Control Plane did not authorize delegation to this worker.');
            }
            return decision.dispatchRef;
        },

        async record(attempt, type) {
            const eventId = `${attempt.processInstanceId}:${attempt.a2aTaskId}:${type}`;
            const receipt = await invoke('recordEvent', { ...attempt, type, eventId }, 'Control Plane event recording failed.');
            if (receipt?.recorded !== true) throw new Error('Control Plane did not acknowledge the runtime event.');
        },
    };

    async function invoke(method, payload, message) {
        try { return await adapter[method](payload); }
        catch { throw new Error(message); }
    }
}
