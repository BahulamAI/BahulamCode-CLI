/**
 * RemoteTrigger Tool — trigger remote execution of a task.
 *
 * Sends a task to a remote agent endpoint for execution.
 * HTTP remains available for legacy integrations; Bahulam agent peers use A2A.
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bahulamHome } from '../core/paths.mjs';
import { readWorkbenchPeerToken } from '../factory/peer-auth.mjs';
import { loadAgentRegistry } from '../sandbox/registry.mjs';
import { publishRecord, RECORDS } from '../sandbox/bus-bridge.mjs';

export const RemoteTriggerTool = {
    name: 'RemoteTrigger',
    description: 'Trigger remote execution of a task on a remote agent.',
    inputSchema: {
        type: 'object',
        properties: {
            endpoint: {
                type: 'string',
                description: 'Remote endpoint URL. For A2A, use the registered agent_card_url from the local Bahulam registry.',
            },
            task: {
                type: 'string',
                description: 'Task description or prompt to execute remotely',
            },
            timeout: {
                type: 'number',
                description: 'Optional timeout in milliseconds (no default timeout for A2A tasks)',
            },
            async: {
                type: 'boolean',
                description: 'Fire-and-forget mode (default: false)',
            },
            protocol: {
                type: 'string',
                enum: ['http', 'a2a'],
                description: 'Remote protocol. Use a2a for Bahulam agents; http preserves the legacy generic endpoint behavior.',
            },
            structured: { type: 'boolean', description: 'Return the receiving agent’s structured Workbench handoff when available.' },
        },
        required: ['task'],
    },

    validateInput(input) {
        return input.task ? [] : ['task is required'];
    },

    async call(input) {
        const endpoint = input.endpoint || process.env.REMOTE_AGENT_URL;
        if (!endpoint) {
            return 'No remote endpoint configured. Set endpoint parameter or REMOTE_AGENT_URL env var.';
        }

        if (input.protocol === 'a2a') {
            return callA2AAgent({ ...input, endpoint, timeoutMs: input.timeout || null, fireAndForget: input.async });
        }

        try {
            const controller = new AbortController();
            const timeout = setTimeout(
                () => controller.abort(),
                input.timeout || 300000
            );

            const res = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(process.env.REMOTE_AGENT_TOKEN && {
                        Authorization: `Bearer ${process.env.REMOTE_AGENT_TOKEN}`,
                    }),
                },
                body: JSON.stringify({
                    task: input.task,
                    async: input.async || false,
                }),
                signal: controller.signal,
            });

            clearTimeout(timeout);

            if (!res.ok) {
                return `Remote error: HTTP ${res.status} ${res.statusText}`;
            }

            if (input.async) {
                return `Task submitted to ${endpoint} (async mode)`;
            }

            const data = await res.json();
            return typeof data.result === 'string'
                ? data.result
                : JSON.stringify(data, null, 2);
        } catch (err) {
            return `Remote trigger error: ${err.message}`;
        }
    },
};

async function callA2AAgent({ endpoint, task, contextId, timeoutMs, fireAndForget, delegateTo, workerIds, operation, dispatchRef, parentTaskId, runId, structured, onTask, onAccepted, onUsage, onToolCalls, onHandoff, onEvent, signal }) {
    let target;
    try { target = new URL(endpoint); }
    catch { return `A2A error: invalid endpoint URL: ${endpoint}`; }
    if (!isRegisteredA2AEndpoint(target.href)) {
        return 'A2A error: endpoint is not present in ~/.bahulam/factory/agent-registry.json.';
    }
    const localHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.hostname);
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && localHost)) {
        return 'A2A error: use HTTPS for remote agents; plain HTTP is allowed only for loopback workstation agents.';
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;
    const messageId = randomUUID();
    const toAgent = registeredSlugFor(target, 'worker');
    const fromAgent = 'orchestrator';
    let client;
    let acceptedTaskId;
    let acceptedNotified = false;
    const cancelAccepted = async () => {
        if (localHost && !dispatchRef && acceptedTaskId) {
            await client.cancelTask({ id: acceptedTaskId, tenant: '', metadata: undefined }, { signal: AbortSignal.timeout(5000) });
        }
    };
    // GAP-09: D_a2a_message for the outgoing delegation (display/transcript only).
    publishRecord(RECORDS.D_A2A_MESSAGE, capDRecord({
        message_id: messageId,
        from_agent: fromAgent,
        to_agent: toAgent,
        payload_json: JSON.stringify({ task: String(task || '') }),
    }));
    try {
        const [{ ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory }, { Message, Role, TaskState }] = await Promise.all([
            import('@a2a-js/sdk/client'),
            import('@a2a-js/sdk'),
        ]);
        const token = localHost && readWorkbenchPeerToken();
        if (dispatchRef && !token) return 'A2A error: managed dispatch requires an authenticated local peer.';
        const overrides = {
            clientConfig: { polling: Boolean(fireAndForget) },
        };
        if (token) {
            overrides.transports = [new JsonRpcTransportFactory({ fetchImpl: (url, opts) => {
                if (new URL(url).origin !== target.origin) throw new Error('Agent Card advertised a different RPC origin.');
                const headers = new Headers(opts?.headers);
                headers.set('X-Bahulam-Workbench-Peer', token);
                return fetch(url, { ...opts, headers, redirect: 'error' });
            } })];
        }
        const factoryOptions = ClientFactoryOptions.createFrom(ClientFactoryOptions.default, overrides);
        if (dispatchRef) factoryOptions.transports = overrides.transports;
        const factory = new ClientFactory(factoryOptions);
        client = await factory.createFromUrl(target.origin, target.pathname);
        const messagePayload = Message.fromJSON({
            messageId: randomUUID(),
            ...(contextId ? { contextId } : {}),
            role: Role.ROLE_USER,
            parts: [{ text: String(task || '') }],
            metadata: {
                ...(delegateTo && { workbenchWorkerId: delegateTo }),
                ...(localHost && workerIds !== undefined && { workbenchWorkerIds: workerIds }),
                ...(operation && { workbenchOperation: operation }),
                ...(dispatchRef && { workbenchDispatchRef: dispatchRef }),
                ...(localHost && parentTaskId && { workbenchParentTaskId: parentTaskId }),
                ...(localHost && runId && { workbenchRunId: runId }),
            },
        });

        // M3: prefer the streaming send so the session can observe live tool
        // progress (statusUpdate markers). Reconstruct the same {task,message}
        // shape the non-streaming path returns so summarizeA2AResult is
        // unchanged. Fall back to blocking sendMessage if streaming is absent.
        let result = null;
        if (typeof client.sendMessageStream === 'function') {
            let finalTask = null;
            let finalMessage = null;
            const streamedArtifacts = [];
            let lastState = null;
            for await (const resp of client.sendMessageStream({ message: messagePayload }, { signal: controller.signal })) {
                const p = resp?.payload;
                if (!p) continue;
                if (p.$case === 'task') acceptedTaskId = p.value?.id || acceptedTaskId;
                if (p.$case === 'statusUpdate') acceptedTaskId = p.value?.taskId || acceptedTaskId;
                if (acceptedTaskId && !acceptedNotified) {
                    acceptedNotified = true;
                    onAccepted?.({ taskId: acceptedTaskId, contextId: p.value?.contextId, endpoint, cancel: cancelAccepted });
                }
                if (p.$case === 'task') finalTask = p.value;
                else if (p.$case === 'message') finalMessage = p.value;
                else if (p.$case === 'artifactUpdate') {
                    if (p.value?.artifact) streamedArtifacts.push(p.value.artifact);
                } else if (p.$case === 'statusUpdate') {
                    if (p.value?.status?.state !== undefined) lastState = p.value.status.state;
                    const marker = p.value?.metadata?.marker;
                    if (marker) {
                        try { onEvent?.({ marker: String(marker), detail: p.value?.metadata?.detail }); } catch { /* observer must not fail the reply */ }
                    }
                }
            }
            if (finalTask || finalMessage || streamedArtifacts.length) {
                result = reconstructStreamResult({ finalTask, finalMessage, streamedArtifacts, lastState });
            } else {
                throw new Error('stream ended without a task or message');
            }
        }
        else {
            result = await client.sendMessage({ message: messagePayload }, { signal: controller.signal });
        }
        const taskResult = result?.task || result;
        onTask?.({ childTaskId: taskResult?.id, state: TaskState[taskResult?.status?.state] });
        const handoff = taskResult?.artifacts?.find(artifact => artifact.metadata?.workbench_handoff)?.metadata.workbench_handoff;
        if (handoff) {
            try { onHandoff?.(handoff); } catch { /* observer must never fail the reply */ }
        }

        if (fireAndForget) {
            const taskId = result?.task?.id || result?.id || 'accepted';
            return `A2A task submitted to ${target.origin} (task id: ${taskId}).`;
        }
        const summary = summarizeA2AResult(result, TaskState);
        if (summary.usage) {
            try { onUsage?.(summary.usage); } catch { /* usage observer must never fail the reply */ }
        }
        if (summary.toolCalls !== null) {
            try { onToolCalls?.(summary.toolCalls); } catch { /* observer must never fail the reply */ }
        }
        // GAP-09: D_a2a_message for the worker's response.
        publishRecord(RECORDS.D_A2A_MESSAGE, capDRecord({
            message_id: randomUUID(),
            response_to_message_id: messageId,
            from_agent: toAgent,
            to_agent: fromAgent,
            payload_json: JSON.stringify({ reply: summary.text }),
        }));
        return structured === true && handoff ? handoff : summary.text;
    } catch (err) {
        if (controller.signal.aborted && localHost && !dispatchRef && acceptedTaskId) {
            try { await cancelAccepted(); }
            catch { /* A disconnected worker may already have finished or stopped. */ }
        }
        return `A2A error: ${signal?.aborted ? 'canceled' : err?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : err.message}`;
    } finally {
        if (timeout) clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
    }
}

/** Authenticated input for an existing task; never starts an untracked model request. */
export async function sendA2AIntervention({ endpoint, taskId, instruction, interventionId, workerId, timeoutMs = 5000 }) {
    if (!isRegisteredA2AEndpoint(endpoint)) throw new Error('Follow-up endpoint is not registered.');
    const url = new URL(endpoint);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Live steering currently requires a local Workbench peer.');
    const token = readWorkbenchPeerToken();
    if (!token) throw new Error('Workbench peer authentication is required.');
    const response = await fetch(`${url.origin}/_bahulam/tasks/${encodeURIComponent(taskId)}/interventions`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', 'X-Bahulam-Workbench-Peer': token },
        body: JSON.stringify({ instruction, interventionId, workerId }),
    });
    if (response.status === 404 || response.status === 409) return { status: 'queued_next_turn', interventionId };
    if (!response.ok) throw new Error(`Workbench follow-up rejected (HTTP ${response.status}).`);
    return response.json();
}

export function reconstructStreamResult({ finalTask, finalMessage, streamedArtifacts = [], lastState = null }) {
    const task = finalTask ? { ...finalTask } : { id: undefined, status: {}, artifacts: [] };
    const artifacts = [...(finalTask?.artifacts || [])];
    const seen = new Set(artifacts.map(a => a?.artifactId || a?.id).filter(Boolean));
    for (const artifact of streamedArtifacts) {
        const id = artifact?.artifactId || artifact?.id;
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        artifacts.push(artifact);
    }
    task.artifacts = artifacts;
    if (lastState !== null) task.status = { ...(task.status || {}), state: lastState };
    return { task, message: finalMessage };
}

const MAX_D_PAYLOAD_JSON_BYTES = 4096;

function capDRecord(record) {
    let payloadJson = record.payload_json;
    if (typeof payloadJson === 'string' && Buffer.byteLength(payloadJson, 'utf8') > MAX_D_PAYLOAD_JSON_BYTES) {
        payloadJson = JSON.stringify({ truncated: true, note: 'D_a2a_message payload_json capped at 4KiB (GAP-09)' });
    }
    return { ...record, payload_json: payloadJson };
}

function registeredSlugFor(target, fallback) {
    try {
        const row = loadAgentRegistry().agents.find(entry => {
            try {
                const a = new URL(entry.agent_card_url);
                const b = new URL(target.href);
                a.hash = ''; b.hash = '';
                return a.href.replace(/\/$/, '') === b.href.replace(/\/$/, '');
            } catch { return false; }
        });
        return row?.agent_slug ?? fallback;
    } catch { return fallback; }
}

export function readWorkbenchRegistry() {
    const file = path.join(bahulamHome(), 'factory', 'agent-registry.json');
    try {
        return loadAgentRegistry(file).agents;
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

function isRegisteredA2AEndpoint(endpoint) {
    try {
        const normalize = value => {
            try {
                const url = new URL(value);
                url.hash = '';
                return url.href.replace(/\/$/, '');
            } catch { return ''; }
        };
        const destination = normalize(endpoint);
        return Boolean(destination) && readWorkbenchRegistry().some(agent =>
            [agent.agent_card_url, agent.routes?.local, agent.routes?.managed].some(route => normalize(route) === destination));
    } catch {
        return false;
    }
}

export function summarizeA2AResult(result, TaskState) {
    const task = result?.task || result;
    const pieces = [];
    for (const artifact of task?.artifacts || []) {
        for (const part of artifact.parts || []) {
            const text = part.text || (part.content?.$case === 'text' ? part.content.value : '');
            if (text) pieces.push(text);
        }
    }
    if (result?.message?.parts) {
        for (const part of result.message.parts) {
            const text = part.text || (part.content?.$case === 'text' ? part.content.value : '');
            if (text) pieces.push(text);
        }
    }
    const output = pieces.join('\n').trim();
    const state = task?.status?.state;
    const id = task?.id || task?.taskId;
    const label = TaskState[state]?.replace('TASK_STATE_', '').toLowerCase();
    const usage = extractUsageMetadata(task, result);
    const toolCalls = extractToolCalls(task, result);
    if (state === TaskState.TASK_STATE_FAILED || state === TaskState.TASK_STATE_CANCELED || state === TaskState.TASK_STATE_REJECTED) {
        return { text: `A2A error: task ${id || 'unknown'} ${label}${output ? `: ${output}` : '.'}`, usage, toolCalls };
    }
    if (output) return { text: `${id ? `A2A task ${id}${label ? ` (${label})` : ''}:\n` : ''}${output}`, usage, toolCalls };
    if (state) return { text: `A2A task ${id || ''} finished with state ${state}; no text artifact was returned.`.trim(), usage, toolCalls };
    return { text: JSON.stringify(result, null, 2), usage, toolCalls };
}

function extractToolCalls(task, result) {
    const candidates = [...(task?.artifacts || []).map(artifact => artifact?.metadata?.tool_calls),
        task?.metadata?.tool_calls, result?.message?.metadata?.tool_calls, result?.metadata?.tool_calls];
    for (const value of candidates) {
        if (Number.isSafeInteger(value) && value >= 0) return value;
    }
    return null;
}

/** Pull the accumulated model usage off the A2A artifact/task metadata. */
function extractUsageMetadata(task, result) {
    const candidates = [];
    for (const artifact of task?.artifacts || []) {
        if (artifact?.metadata?.usage) candidates.push(artifact.metadata.usage);
        else if (artifact?.metadata?.model_usage) candidates.push(artifact.metadata.model_usage);
    }
    if (task?.metadata?.usage) candidates.push(task.metadata.usage);
    else if (task?.metadata?.model_usage) candidates.push(task.metadata.model_usage);
    if (result?.message?.metadata?.usage) candidates.push(result.message.metadata.usage);
    if (result?.metadata?.usage) candidates.push(result.metadata.usage);

    let merged = null;
    for (const usage of candidates) {
        if (!usage || typeof usage !== 'object') continue;
        merged ??= { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
        const pick = (keys) => {
            for (const key of keys) {
                const value = Number(usage[key]);
                if (Number.isFinite(value) && value >= 0) return value;
            }
            return null;
        };
        const input = pick(['input_tokens', 'inputTokens', 'prompt_tokens', 'total_input_tokens']);
        const output = pick(['output_tokens', 'outputTokens', 'completion_tokens', 'total_output_tokens']);
        const cost = pick(['cost_usd', 'costUsd', 'total_cost_usd', 'total_cost', 'cost']);
        if (input !== null) merged.input_tokens += input;
        if (output !== null) merged.output_tokens += output;
        if (cost !== null) merged.cost_usd += cost;
        if (typeof usage.model === 'string' && usage.model) merged.model = usage.model;
    }
    return merged;
}
