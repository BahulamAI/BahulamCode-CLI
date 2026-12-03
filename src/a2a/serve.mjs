import express from 'express';
import {
    A2A_PROTOCOL_VERSION,
    AGENT_CARD_PATH,
    TaskState,
    Role,
} from '@a2a-js/sdk';
import {
    InMemoryTaskStore,
    DefaultRequestHandler,
    AgentEvent,
} from '@a2a-js/sdk/server';
import {
    agentCardHandler,
    jsonRpcHandler,
    UserBuilder,
} from '@a2a-js/sdk/server/express';
import { dispatch } from '../orchestration/dispatch.mjs';

/**
 * `bahulam serve --agent <slug> | --workflow <name> [--port N]`
 *
 * Runs a Bahulam agent (npm-installed) as an A2A server — JSON-RPC + agent
 * card on /.well-known/agent-card.json — using the official @a2a-js/sdk
 * (A2A Protocol v1.0, Apache-2.0). This is what makes every Bahulam agent a
 * peer: the orchestrator and each per-repo agent expose the same A2A surface
 * and talk to each other over SendMessage.
 *
 * Executor: streams the agent's local deterministic graph (dispatch → runGraph)
 * as A2A task events (submitted → working → artifact → completed). Cancellation
 * checks are at every yield point; cancelTask flips a Set entry that the
 * iterator loop observes between events.
 */

/** Resolve the target agent/workflow and build a request-handler + executor pair. */
export async function runA2AServer({ agent, workflow, port = 8777, host = '127.0.0.1', emit = console.log }) {
    if (!agent && !workflow) {
        throw new Error('bahulam serve requires --agent <slug> or --workflow <name>');
    }

    const { PluginRegistry } = await import('../plugins/registry.mjs');
    const { listLocalWorkflows } = await import('../agents/workflow_scaffold.mjs');
    const pluginRegistry = new PluginRegistry().scan();
    const toolExecutor = await createServeExecutor(pluginRegistry);

    const agentCard = buildAgentCard({ agent, workflow, host, port });
    const taskStore = new InMemoryTaskStore();
    const cancelledSet = new Set();

    const executor = {
        async execute(requestContext, eventBus) {
            const { userMessage, taskId, contextId } = requestContext;
            const instruction = extractText(userMessage.parts);
            const events = serverEvents(eventBus, taskId, contextId);
            const signal = new AbortController();
            const check = () => {
                if (cancelledSet.has(taskId)) throw new AbortError('cancel requested');
                if (signal.signal.aborted) throw new AbortError('client aborted');
            };

            // Every A2A streaming turn begins with a task snapshot (submitted).
            events.submit(userMessage);

            try {
                const outcome = await dispatch({
                    type: 'invoke',
                    source: 'a2a:serve',
                    target: agent ? { kind: 'agent', slug: agent } : { kind: 'workflow', slug: workflow },
                    params: { instruction },
                    channel: 'local',
                    substrate: 'direct',
                    signal: signal.signal,
                }, {
                    toolExecutor,
                    listRunnables: () => toolExecutor.listRunnables(),
                    listLocalWorkflows: () => listLocalWorkflows(process.cwd()),
                    renderEvent: (event) => events.render(event, check),
                    credentials: { apiKey: process.env.ANTHROPIC_API_KEY, openRouterKey: process.env.OPENROUTER_API_KEY },
                    modelTransport: 'direct',
                    gatewayUrl: null,
                    gatewayToken: null,
                    sessionId: `a2a_${taskId}`,
                    defaultModel: null,
                    cwd: process.cwd(),
                });

                if (!outcome.dispatched) {
                    events.fail(outcome.reason || 'agent not found');
                    return;
                }
                const result = outcome.result || {};
                const ok = result.status !== 'failed' && result.success !== false;
                events.done(ok, result.output || '');
            } catch (err) {
                if (err?.name === 'AbortError') {
                    events.cancel();
                } else {
                    events.fail(err?.message || String(err));
                }
            }
        },
        async cancelTask(taskId) {
            cancelledSet.add(taskId);
        },
    };

    const requestHandler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const app = express();
    app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: requestHandler }));
    app.use(jsonRpcHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication }));

    return new Promise((resolve) => {
        const server = app.listen(port, host, () => {
            emit(`[bahulam:a2a] ${agent ? `agent:${agent}` : `workflow:${workflow}`} on http://${host}:${port} (A2A v${A2A_PROTOCOL_VERSION})`);
            emit(`[bahulam:a2a] Agent card: http://${host}:${port}/${AGENT_CARD_PATH}`);
            resolve(server);
        });
    });
}

/** Map an agent/workflow target to the A2A agent-card shape (v1.0). */
export function buildAgentCard({ agent, workflow, host = '127.0.0.1', port = 8777 }) {
    const name = agent ? `Bahulam agent:${agent}` : `Bahulam workflow:${workflow}`;
    const desc = agent
        ? `Bahulam agent '${agent}' (npm-installed, A2A peer). Handles tasks autonomously via its sub-agent setup.`
        : `Bahulam workflow '${workflow}' (npm-installed, A2A peer).`;
    return {
        name,
        description: desc,
        supportedInterfaces: [{
            url: `http://${host}:${port}/`,
            protocolBinding: 'JSONRPC',
            tenant: '',
            protocolVersion: A2A_PROTOCOL_VERSION,
        }],
        provider: { organization: 'Bahulam', url: 'https://bahulam.ai' },
        version: '1.0.0',
        capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false },
        securitySchemes: {},
        securityRequirements: [],
        defaultInputModes: ['text'],
        defaultOutputModes: ['text'],
        skills: [],
        documentationUrl: '',
        signatures: [],
    };
}

function serverEvents(eventBus, taskId, contextId) {
    const base = { taskId, contextId };
    return {
        submit(userMessage) {
            eventBus.publish(AgentEvent.task({
                id: taskId,
                contextId,
                status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: new Date().toISOString(), message: undefined },
                artifacts: [],
                history: [userMessage],
                metadata: userMessage.metadata,
            }));
        },
        render(ev, check) {
            const type = ev?.type;
            if (type === 'status' || type === 'progress') {
                check();
                eventBus.publish(AgentEvent.statusUpdate({
                    ...base,
                    status: { state: TaskState.TASK_STATE_WORKING, timestamp: new Date().toISOString(), message: undefined },
                    metadata: { marker: ev?.marker || '', detail: String(ev?.message || ev?.detail || '') },
                }));
            }
        },
        done(ok, output) {
            if (output) {
                eventBus.publish(AgentEvent.artifactUpdate({
                    ...base,
                    artifact: {
                        artifactId: crypto.randomUUID(),
                        name: 'Result',
                        description: 'Agent result',
                        parts: [{ content: { $case: 'text', value: output }, metadata: undefined, filename: '', mediaType: 'text/plain' }],
                        metadata: undefined,
                        extensions: [],
                    },
                    lastChunk: true,
                    append: false,
                    metadata: undefined,
                }));
            }
            eventBus.publish(AgentEvent.statusUpdate({
                ...base,
                status: { state: ok ? TaskState.TASK_STATE_COMPLETED : TaskState.TASK_STATE_FAILED, timestamp: new Date().toISOString(), message: undefined },
                metadata: undefined,
            }));
        },
        fail(message) {
            eventBus.publish(AgentEvent.statusUpdate({
                ...base,
                status: {
                    state: TaskState.TASK_STATE_FAILED,
                    timestamp: new Date().toISOString(),
                    message: {
                        role: Role.ROLE_AGENT,
                        messageId: crypto.randomUUID(),
                        parts: [{ content: { $case: 'text', value: String(message) }, metadata: undefined, filename: '', mediaType: 'text/plain' }],
                        taskId,
                        contextId,
                        extensions: [],
                        metadata: {},
                        referenceTaskIds: [],
                    },
                },
                metadata: undefined,
            }));
        },
        cancel() {
            eventBus.publish(AgentEvent.statusUpdate({
                ...base,
                status: { state: TaskState.TASK_STATE_CANCELED, timestamp: new Date().toISOString(), message: undefined },
                metadata: undefined,
            }));
        },
    };
}

/** LocalAgent-style executor creation for serve mode. */
async function createServeExecutor(pluginRegistry) {
    const { createToolExecutor } = await import('../core/tool-executor.mjs');
    const runDelegateFromTool = async ({ slug, instruction }) => {
        const outcome = await dispatch({
            type: 'invoke',
            source: 'tool:delegate',
            target: { kind: 'agent', slug },
            params: { instruction: instruction || '' },
            channel: 'local',
            substrate: 'direct',
        }, {
            toolExecutor: null,
            listRunnables: () => [],
            listLocalWorkflows: () => [],
            renderEvent: () => {},
            credentials: { apiKey: process.env.ANTHROPIC_API_KEY, openRouterKey: process.env.OPENROUTER_API_KEY },
            modelTransport: 'direct',
            gatewayUrl: null,
            gatewayToken: null,
            sessionId: `a2a_delegate_${Date.now()}`,
            defaultModel: null,
            cwd: process.cwd(),
        });
        return outcome;
    };
    return createToolExecutor({ pluginRegistry, delegateRunner: runDelegateFromTool });
}

function extractText(parts) {
    const text = (parts || []).find(p => p.content?.$case === 'text')?.content?.value;
    return typeof text === 'string' ? text : '';
}

class AbortError extends Error {
    constructor(msg) { super(msg); this.name = 'AbortError'; }
}

/** CLI entry. */
export async function main(argv = process.argv.slice(2)) {
    const opts = { agent: null, workflow: null, port: 8777, host: '127.0.0.1' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--agent') opts.agent = argv[++i];
        else if (a === '--workflow') opts.workflow = argv[++i];
        else if (a === '--port' || a === '-p') opts.port = Number(argv[++i]);
        else if (a === '--host') opts.host = argv[++i];
        else if (a === 'serve') { /* subcommand token */ }
        else throw new Error(`Unknown serve flag: ${a}`);
    }
    await runA2AServer(opts);
}