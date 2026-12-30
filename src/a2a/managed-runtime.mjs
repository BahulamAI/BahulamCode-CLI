import { createHash, randomUUID } from 'node:crypto';

const adapterMethods = ['registerRuntime', 'claimDispatch', 'authorizeDelegation', 'recordEvent'];
const isId = value => typeof value === 'string' && value.trim().length > 0;
const instructionHash = instruction => createHash('sha256').update(instruction).digest('hex');

export function registeredAgentSpec(record) {
    if (!record) return null;
    return {
        definition_id: record.definition_id,
        definition_version: record.definition_version,
        definition_hash: record.definition_hash,
        effective_tools: [...record.effective_tools].sort(),
    };
}

export function sameAgentSpec(expected, actual) {
    if (!expected || !actual) return !expected && !actual;
    return expected.definition_id === actual.definition_id
        && expected.definition_version === actual.definition_version
        && expected.definition_hash === actual.definition_hash
        && Array.isArray(actual.effective_tools)
        && JSON.stringify(expected.effective_tools) === JSON.stringify([...actual.effective_tools].sort());
}

/** Agent-side boundary. The adapter owns credentials, policy and durable storage. */
export function createManagedRuntime(adapter, entry, { capabilities = [], agentSpec = null } = {}) {
    for (const method of adapterMethods) {
        if (typeof adapter?.[method] !== 'function') throw new Error(`Managed A2A adapter must implement ${method}.`);
    }

    const identity = Object.freeze({
        agentId: entry.id,
        processInstanceId: randomUUID(),
        role: entry.kind === 'repository' ? 'worker' : 'orchestrator',
        rootId: entry.kind === 'repository' ? entry.id : null,
        agentCardUrl: entry.agent_card_url,
        status: 'ready',
        observedAt: new Date().toISOString(),
        ...(agentSpec && { agentSpec }),
        capabilities: [...new Set(capabilities.filter(value => typeof value === 'string'))],
    });

    return {
        async register() {
            const receipt = await invoke('registerRuntime', identity, 'Control Plane registration failed.');
            if (receipt?.registered !== true || (agentSpec && !sameAgentSpec(agentSpec, receipt.agent_spec))) throw new Error('Control Plane registration was rejected.');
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
                || receipt.a2aTaskId !== taskId || !sameAgentSpec(agentSpec, receipt.agentSpec) || ![receipt.runId, receipt.taskId, receipt.attemptId].every(isId)) {
                throw new Error('Control Plane did not authorize this execution attempt.');
            }
            return Object.freeze({
                agentId: identity.agentId,
                processInstanceId: identity.processInstanceId,
                dispatchRef,
                a2aTaskId: taskId,
                runId: receipt.runId,
                taskId: receipt.taskId,
                attemptId: receipt.attemptId,
            });
        },

        async authorizeDelegation(parent, workerId, instruction, operation, workerHandoff = false) {
            const decision = await invoke('authorizeDelegation', {
                parent, workerId, instructionDigest: instructionHash(instruction), operation, workerHandoff,
            }, 'Control Plane delegation authorization failed.');
            if (decision?.authorized !== true || decision.workerId !== workerId || !isId(decision.dispatchRef)) {
                throw new Error('Control Plane did not authorize delegation to this worker.');
            }
            return decision.dispatchRef;
        },

        async stagePatch(attempt, proposal) {
            return invoke('stagePatch', {
                patch_id: proposal.id, dispatch_ref: attempt.dispatchRef, process_instance_id: identity.processInstanceId,
                patch_hash: proposal.patchHash, definition_hash: proposal.definitionHash,
                base_revision: proposal.baseRevision, path: proposal.path,
            }, 'Control Plane refused to stage the managed patch.');
        },

        async stageAgentSpec(attempt, draft) {
            return invoke('stageAgentSpec', {
                ...draft, dispatch_ref: attempt.dispatchRef, process_instance_id: identity.processInstanceId,
            }, 'Control Plane refused to stage the AgentSpec draft.');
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
