/**
 * RemoteTrigger Tool — trigger remote execution of a task.
 *
 * Sends a task to a remote agent endpoint for execution.
 * HTTP remains available for legacy integrations; Bahulam agent peers use A2A.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
            return callA2AAgent({ endpoint, task: input.task, timeoutMs: input.timeout || 300000, fireAndForget: input.async });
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

async function callA2AAgent({ endpoint, task, timeoutMs, fireAndForget }) {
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
    try {
        const [{ ClientFactory }, { Message, Role }] = await Promise.all([
            import('@a2a-js/sdk/client'),
            import('@a2a-js/sdk'),
        ]);
        const factory = new ClientFactory({ clientConfig: { polling: Boolean(fireAndForget) } });
        const client = await factory.createFromUrl(target.origin, target.pathname);
        const result = await client.sendMessage({
            message: Message.fromJSON({
                messageId: globalThis.crypto?.randomUUID?.() || `msg_${Date.now()}`,
                role: Role.ROLE_USER,
                parts: [{ text: String(task || '') }],
            }),
        }, { signal: controller.signal });

        if (fireAndForget) {
            const taskId = result?.task?.id || result?.id || 'accepted';
            return `A2A task submitted to ${target.origin} (task id: ${taskId}).`;
        }
        return summarizeA2AResult(result);
    } catch (err) {
        return `A2A error: ${err?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : err.message}`;
    } finally {
        clearTimeout(timeout);
    }
}

function isRegisteredA2AEndpoint(endpoint) {
    const home = process.env.BAHULAM_HOME || path.join(os.homedir(), '.bahulam');
    const file = path.join(home, 'factory', 'agent-registry.json');
    try {
        const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
        const normalize = value => {
            try {
                const url = new URL(value);
                url.hash = '';
                return url.href.replace(/\/$/, '');
            } catch { return ''; }
        };
        return Array.isArray(registry.agents)
            && registry.agents.some(agent => normalize(agent.agent_card_url) === normalize(endpoint));
    } catch {
        return false;
    }
}

function summarizeA2AResult(result) {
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
    if (output) return `${id ? `A2A task ${id}${state ? ` (${state})` : ''}:\n` : ''}${output}`;
    if (state) return `A2A task ${id || ''} finished with state ${state}; no text artifact was returned.`.trim();
    return JSON.stringify(result, null, 2);
}
