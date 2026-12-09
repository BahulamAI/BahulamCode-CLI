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
                description: 'Timeout in milliseconds (default: 300000)',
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
            return callA2AAgent({ endpoint, task: input.task, timeoutMs: input.timeout || 300000, fireAndForget: input.async, delegateTo: input.delegateTo, operation: input.operation, dispatchRef: input.dispatchRef, parentTaskId: input.parentTaskId, onTask: input.onTask });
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

async function callA2AAgent({ endpoint, task, timeoutMs, fireAndForget, delegateTo, operation, dispatchRef, parentTaskId, onTask }) {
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
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const messageId = randomUUID();
    const toAgent = registeredSlugFor(target, 'worker');
    const fromAgent = 'orchestrator';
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
        const client = await factory.createFromUrl(target.origin, target.pathname);
        const result = await client.sendMessage({
            message: Message.fromJSON({
                messageId: randomUUID(),
                role: Role.ROLE_USER,
                parts: [{ text: String(task || '') }],
                metadata: {
                    ...(delegateTo && { workbenchWorkerId: delegateTo }),
                    ...(operation && { workbenchOperation: operation }),
                    ...(dispatchRef && { workbenchDispatchRef: dispatchRef }),
                    ...(localHost && parentTaskId && { workbenchParentTaskId: parentTaskId }),
                },
            }),
        }, { signal: controller.signal });
        const taskResult = result?.task || result;
        onTask?.({ childTaskId: taskResult?.id, state: TaskState[taskResult?.status?.state] });

        if (fireAndForget) {
            const taskId = result?.task?.id || result?.id || 'accepted';
            return `A2A task submitted to ${target.origin} (task id: ${taskId}).`;
        }
        const summary = summarizeA2AResult(result, TaskState);
        // GAP-09: D_a2a_message for the worker's response.
        publishRecord(RECORDS.D_A2A_MESSAGE, capDRecord({
            message_id: randomUUID(),
            response_to_message_id: messageId,
            from_agent: toAgent,
            to_agent: fromAgent,
            payload_json: JSON.stringify({ reply: summary }),
        }));
        return summary;
    } catch (err) {
        return `A2A error: ${err?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : err.message}`;
    } finally {
        clearTimeout(timeout);
    }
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
        return readWorkbenchRegistry().some(agent => normalize(agent.agent_card_url) === normalize(endpoint));
    } catch {
        return false;
    }
}

function summarizeA2AResult(result, TaskState) {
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
    if (state === TaskState.TASK_STATE_FAILED || state === TaskState.TASK_STATE_CANCELED || state === TaskState.TASK_STATE_REJECTED) {
        return `A2A error: task ${id || 'unknown'} ${label}${output ? `: ${output}` : '.'}`;
    }
    if (output) return `${id ? `A2A task ${id}${label ? ` (${label})` : ''}:\n` : ''}${output}`;
    if (state) return `A2A task ${id || ''} finished with state ${state}; no text artifact was returned.`.trim();
    return JSON.stringify(result, null, 2);
}
