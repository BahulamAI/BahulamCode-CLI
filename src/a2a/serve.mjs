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
import { realpathSync } from 'node:fs';
import { BahulamAuth } from '../auth/bahulam-auth.mjs';
import { resolveGatewayUrl } from '../core/backend-url.mjs';
import { readWorkbenchRegistry, RemoteTriggerTool } from '../tools/remote-trigger.mjs';
import { matchesWorkbenchPeerToken, readWorkbenchPeerToken } from '../factory/peer-auth.mjs';
import { runSandboxCommand } from '../factory/sandbox-execution.mjs';
import { createManagedRuntime } from './managed-runtime.mjs';
import { createRunJournal } from '../factory/run-journal.mjs';
import { traceDocumentTools } from '../factory/document-audit.mjs';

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
export async function runA2AServer({ agent, workflow, port = 8777, host = '127.0.0.1', local = false, sandboxCompose = null, controlPlane = null, emit = console.log }) {
    if (!agent && !workflow) {
        throw new Error('bahulam serve requires --agent <slug> or --workflow <name>');
    }

    const cwd = process.cwd();
    if (sandboxCompose && (!local || agent !== 'worker')) throw new Error('--sandbox-compose requires a local Workbench worker.');
    const peerToken = local && readWorkbenchPeerToken();
    if (local && !peerToken) throw new Error('Run workbench init before starting a local A2A server.');
    if (controlPlane && (!local || workflow || !['orchestrator', 'worker'].includes(agent))) {
        throw new Error('Managed A2A requires a local Workbench orchestrator or worker.');
    }
    const registeredAgent = (controlPlane || sandboxCompose) ? findLocalAgent(agent, port, host) : null;
    const managed = controlPlane ? createManagedRuntime(controlPlane, registeredAgent) : null;
    let observe = () => {};
    if (local && !workflow && ['orchestrator', 'worker'].includes(agent)) {
        try {
            const discovered = registeredAgent ?? findLocalAgent(agent, port, host);
            observe = createRunJournal(discovered.id, managed ? 'managed' : sandboxCompose ? 'sandbox' : 'local');
        } catch {
            // Unregistered local servers can continue without a Workbench journal.
        }
    }
    const modelOptions = serveModelOptions(local, host);
    const { PluginRegistry } = await import('../plugins/registry.mjs');
    const { listLocalWorkflows } = await import('../agents/workflow_scaffold.mjs');
    const pluginRegistry = new PluginRegistry().scan();
    const toolExecutor = await createServeExecutor(pluginRegistry, modelOptions, managed !== null);

    const agentCard = buildAgentCard({ agent, workflow, host, port });
    const taskStore = new InMemoryTaskStore();
    const cancelledSet = new Set();

    const executor = {
        async execute(requestContext, eventBus) {
            const { userMessage, taskId, contextId } = requestContext;
            const instruction = extractText(userMessage.parts);
            const events = serverEvents(eventBus, taskId, contextId);
            const { workbenchDispatchRef, ...publicMetadata } = userMessage.metadata || {};
            let attempt = null;
            let executionError = null;
            let failureKind = null;
            const targetWorkerId = shortIdentifier(publicMetadata.workbenchWorkerId);
            const parentTaskId = shortIdentifier(publicMetadata.workbenchParentTaskId);
            const trace = (kind, fields) => observe(kind, { taskId, parentTaskId, ...fields });
            trace('task.submitted', { targetWorkerId, operation: publicMetadata.workbenchOperation === 'sandbox-exec' ? 'sandbox-exec' : 'delegate' });
            const signal = new AbortController();
            const check = () => {
                if (cancelledSet.has(taskId)) throw new AbortError('cancel requested');
                if (signal.signal.aborted) throw new AbortError('client aborted');
            };

            // Every A2A streaming turn begins with a task snapshot (submitted).
            events.submit(workbenchDispatchRef === undefined ? userMessage : { ...userMessage, metadata: publicMetadata });
            const finish = async (ok, output) => {
                if (attempt) {
                    try { await managed.record(attempt, ok ? 'completed' : 'failed'); }
                    catch (error) {
                        const artifactId = events.done(false, error.message);
                        trace('task.failed', { reason: 'event_not_acknowledged', hasArtifact: Boolean(artifactId), artifactId });
                        return;
                    }
                }
                const artifactId = events.done(ok, output);
                trace(ok ? 'task.completed' : 'task.failed', { reason: ok ? undefined : failureKind || 'execution_failed', hasArtifact: Boolean(artifactId), artifactId });
            };

            try {
                const workerId = userMessage.metadata?.workbenchWorkerId;
                const operation = userMessage.metadata?.workbenchOperation;
                if (operation !== undefined && operation !== 'sandbox-exec') throw new Error('Unknown Workbench operation.');
                if (managed) {
                    attempt = await managed.claim({ dispatchRef: workbenchDispatchRef, taskId, instruction, workerId, operation });
                    await managed.record(attempt, 'started');
                    trace('task.authorized', { runId: attempt.runId, controlTaskId: attempt.taskId, attemptId: attempt.attemptId });
                } else if (workbenchDispatchRef !== undefined) {
                    throw new Error('This Workbench agent is not running in managed mode.');
                }
                trace('task.started');
                if (workerId !== undefined) {
                    if (!local || agent !== 'orchestrator') throw new Error('Workbench delegation requires the local orchestrator.');
                    const worker = readWorkbenchRegistry().find(entry => entry.id === workerId && entry.kind === 'repository');
                    if (!worker?.agent_card_url) throw new Error('The requested Workbench worker is not registered.');
                    const dispatchRef = managed ? await managed.authorizeDelegation(attempt, workerId, instruction, operation) : undefined;
                    check();
                    trace('handoff.sent', { targetWorkerId: worker.id });
                    let receipt;
                    const output = await RemoteTriggerTool.call({ endpoint: worker.agent_card_url, task: instruction, protocol: 'a2a', operation,
                        dispatchRef, parentTaskId: taskId, onTask: task => { receipt = task; } });
                    check();
                    const ok = !output.startsWith('A2A error:');
                    trace(ok ? 'handoff.returned' : 'handoff.failed', { targetWorkerId: worker.id, ...receipt });
                    if (!ok) failureKind = 'handoff_failed';
                    await finish(ok, output);
                    return;
                }
                if (sandboxCompose || operation === 'sandbox-exec') {
                    if (!sandboxCompose || operation !== 'sandbox-exec') throw new Error('Use workbench exec with a sandbox-enabled worker.');
                    failureKind = 'sandbox_execution_failed';
                    trace('sandbox.started');
                    const result = await runSandboxCommand({ cwd, composeFile: sandboxCompose, command: instruction, signal: signal.signal });
                    trace('sandbox.finished', { sandboxId: result.sandbox_id, revision: result.revision, exitCode: result.exit_code, durationMs: result.duration_ms });
                    check();
                    await finish(result.exit_code === 0 && result.status === 'passed', JSON.stringify(result));
                    return;
                }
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
                    listLocalWorkflows: () => listLocalWorkflows(cwd),
                    renderEvent: (event) => {
                        if (event.type === 'error') executionError = event.data?.message || 'Agent execution failed';
                        if (event.type === 'tool_call' || event.type === 'tool_done') {
                            const { tool, call_id, duration_ms, success, args, agent: delegatedAgent, _mcp_server: mcpServer } = event.data || {};
                            const toolName = tool?.toLowerCase();
                            trace(event.type === 'tool_call' ? 'tool.started' : 'tool.finished', {
                                tool: shortIdentifier(tool), callId: shortIdentifier(call_id), durationMs: numberOrNull(duration_ms),
                                success: typeof success === 'boolean' ? success : undefined,
                                skill: toolName === 'skill' || toolName === 'skill_view' ? shortIdentifier(args?.skill || args?.name) : undefined,
                                subagent: toolName === 'delegate' ? shortIdentifier(delegatedAgent?.slug || args?.agent || args?.slug || args?.name || args?.sub_agent) : undefined,
                                mcpServer: shortIdentifier(mcpServer),
                            });
                            if (event.type === 'tool_done') traceDocumentTools(trace, event.data);
                        }
                        events.render(event, check);
                    },
                    onInstructionFiles: files => trace('context.instructions', {
                        files: files.map(file => ({ path: file.path, hash: file.hash })),
                    }),
                    onModelUsage: ({ requestedModel, reportedModel, usage, cache }) => trace('model.response', {
                        requestedModel: shortIdentifier(requestedModel), reportedModel: shortIdentifier(reportedModel),
                        inputTokens: numberOrNull(usage?.input_tokens), outputTokens: numberOrNull(usage?.output_tokens),
                        cacheReadTokens: numberOrNull(cache?.read), cacheWriteTokens: numberOrNull(cache?.write),
                        cachePromptTokens: numberOrNull(cache?.prompt), costUsd: numberOrNull(usage?.cost),
                    }),
                    ...modelOptions,
                    sessionId: `a2a_${taskId}`,
                    defaultModel: null,
                    cwd,
                });

                if (!outcome.dispatched) {
                    if (managed) await finish(false, outcome.reason || 'agent not found');
                    else { trace('task.failed', { reason: 'agent_not_found' }); events.fail(outcome.reason || 'agent not found'); }
                    return;
                }
                const result = outcome.result || {};
                const ok = !executionError && result.status !== 'failed' && result.success !== false;
                await finish(ok, executionError || result.output || '');
            } catch (err) {
                if (err?.name === 'AbortError') {
                    trace('task.canceled');
                    events.cancel();
                } else {
                    await finish(false, err?.message || String(err));
                }
            }
        },
        async cancelTask(taskId) {
            if (managed) throw new Error('Managed cancellation must be authorized by the Control Plane.');
            cancelledSet.add(taskId);
        },
    };

    const requestHandler = new DefaultRequestHandler(agentCard, taskStore, executor);

    const app = express();
    let ready = !managed;
    app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: requestHandler }));
    if (peerToken) app.use((req, res, next) => {
        if (!matchesWorkbenchPeerToken(peerToken, req.get('X-Bahulam-Workbench-Peer'))) return res.sendStatus(401);
        if (!ready) return res.sendStatus(503);
        next();
    });
    app.use(jsonRpcHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication }));

    return new Promise((resolve, reject) => {
        const server = app.listen(port, host, async () => {
            if (managed) {
                try { await managed.register(); }
                catch (error) { server.close(() => reject(error)); return; }
                ready = true;
            }
            observe('agent.online');
            if (registeredAgent || (local && !workflow)) {
                try {
                    const { loadSettings } = await import('../config/settings.mjs');
                    const settings = await loadSettings();
                    const mcp = [
                        ...Object.keys(settings.mcpServers || {}),
                        ...pluginRegistry.listMcpServers().map(server => server.name),
                    ];
                    const names = values => [...new Set(values.map(shortIdentifier).filter(Boolean))].sort();
                    observe('agent.capabilities', {
                        subagents: names(toolExecutor.listRunnables().filter(item => item.slug !== agent).map(item => item.slug)),
                        skills: names(toolExecutor.listSkills().map(skill => skill.name)),
                        mcpServers: names(mcp),
                    });
                } catch { /* Inventory must not prevent the agent from starting. */ }
            }
            emit(`[bahulam:a2a] ${agent ? `agent:${agent}` : `workflow:${workflow}`} on http://${host}:${port} (A2A v${A2A_PROTOCOL_VERSION})`);
            emit(`[bahulam:a2a] Agent card: http://${host}:${port}/${AGENT_CARD_PATH}`);
            resolve(server);
        });
        server.once('error', reject);
    });
}

function shortIdentifier(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9_./:@+\-%]{1,160}$/.test(value) ? value : undefined;
}

function numberOrNull(value) {
    return Number.isFinite(value) && value >= 0 ? value : null;
}

function findLocalAgent(agent, port, host) {
    const kind = agent === 'worker' ? 'repository' : 'orchestrator';
    const root = kind === 'repository' ? realpathSync(process.cwd()) : null;
    const cardUrl = buildAgentCard({ agent, host, port }).supportedInterfaces[0].url;
    const registered = readWorkbenchRegistry().find(entry => entry.kind === kind
        && (!root || entry.project_root === root) && new URL(entry.agent_card_url).origin === new URL(cardUrl).origin);
    if (!registered) throw new Error('Start the Workbench agent from its registered root on its assigned endpoint.');
    return registered;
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
            const artifactId = output ? crypto.randomUUID() : undefined;
            if (output) {
                eventBus.publish(AgentEvent.artifactUpdate({
                    ...base,
                    artifact: {
                        artifactId,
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
            return artifactId;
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
async function createServeExecutor(pluginRegistry, modelOptions, managed) {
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
            ...modelOptions,
            sessionId: `a2a_delegate_${Date.now()}`,
            defaultModel: null,
            cwd: process.cwd(),
        });
        return outcome;
    };
    const executor = createToolExecutor({ pluginRegistry, delegateRunner: managed ? null : runDelegateFromTool });
    return {
        ...executor,
        listPluginToolSchemas: () => [
            ...executor.listPluginToolSchemas(),
            ...(!managed ? [{
                name: RemoteTriggerTool.name,
                description: 'Send a text task to a registered Workbench A2A agent and wait for the result.',
                input_schema: {
                    type: 'object',
                    properties: {
                        endpoint: RemoteTriggerTool.inputSchema.properties.endpoint,
                        task: RemoteTriggerTool.inputSchema.properties.task,
                        protocol: { type: 'string', enum: ['a2a'] },
                    },
                    required: ['endpoint', 'task'],
                },
            }] : []),
        ],
        async execute(name, args, options) {
            if (name !== RemoteTriggerTool.name) return executor.execute(name, args, options);
            if (managed) return { success: false, output: 'Managed A2A delegation requires Control Plane authorization.' };
            if (!args?.endpoint || !args?.task) return { success: false, output: 'A2A requires an endpoint and a task.' };
            const output = await RemoteTriggerTool.call({ endpoint: args.endpoint, task: args.task, protocol: 'a2a' });
            return { success: !output.startsWith('A2A error:'), output };
        },
    };
}

function serveModelOptions(local, host) {
    if (!local) {
        return {
            modelTransport: 'direct',
            credentials: { apiKey: process.env.ANTHROPIC_API_KEY, openRouterKey: process.env.OPENROUTER_API_KEY },
        };
    }
    const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
    const gatewayUrl = resolveGatewayUrl();
    if (!loopback.has(host) || !loopback.has(new URL(gatewayUrl).hostname)) {
        throw new Error('serve --local requires a loopback listener and a loopback Bahulam Gateway URL.');
    }
    const { token } = new BahulamAuth().loadCredentials();
    if (!token) throw new Error('Sign in with the local Bahulam CLI before starting an agent with serve --local.');
    return { modelTransport: 'gateway', gatewayUrl, gatewayToken: token };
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
    let useControlPlane = false;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--agent') opts.agent = argv[++i];
        else if (a === '--workflow') opts.workflow = argv[++i];
        else if (a === '--port' || a === '-p') opts.port = Number(argv[++i]);
        else if (a === '--host') opts.host = argv[++i];
        else if (a === '--local') opts.local = true;
        else if (a === '--sandbox-compose') opts.sandboxCompose = argv[++i];
        else if (a === '--control-plane') useControlPlane = true;
        else if (a === 'serve') { /* subcommand token */ }
        else throw new Error(`Unknown serve flag: ${a}`);
    }
    if (useControlPlane) {
        const { createControlPlaneHttpAdapter } = await import('./control-plane-client.mjs');
        opts.controlPlane = createControlPlaneHttpAdapter();
    }
    await runA2AServer(opts);
}
