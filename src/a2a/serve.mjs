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
import { authorPluginPackage, PLUGIN_DRAFT_OPERATION } from '../plugins/orchestrator-package-drafts.mjs';
import { createAgentSpecDrafter } from '../agents/managed-agent-spec-drafts.mjs';
import { dispatch } from '../orchestration/dispatch.mjs';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { BahulamAuth } from '../auth/bahulam-auth.mjs';
import { resolveGatewayUrl } from '../core/backend-url.mjs';
import { readWorkbenchRegistry, RemoteTriggerTool } from '../tools/remote-trigger.mjs';
import { matchesWorkbenchPeerToken, readWorkbenchPeerToken } from '../factory/peer-auth.mjs';
import { runSandboxCommand, SessionSandboxManager } from '../factory/sandbox-execution.mjs';
import { createManagedRuntime, registeredAgentSpec, sameAgentSpec } from './managed-runtime.mjs';
import { createRunJournal } from '../factory/run-journal.mjs';
import { traceDocumentTools } from '../factory/document-audit.mjs';
import { runGatewayTokenPreflight } from '../sandbox/gateway-preflight.mjs';
import { updateRegistryRow, writeAgentRegistry, defaultRegistryPath } from '../sandbox/registry.mjs';
import { publishRecord, RECORDS } from '../sandbox/bus-bridge.mjs';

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
export async function runA2AServer({ agent, workflow, port = 8777, host = '127.0.0.1', local = false, sandboxCompose = null, controlPlane = null, preflightGateway = false, emit = console.log, agentSpec = null, approvedTools = [], workbenchInstance = null }) {
    if (workbenchInstance && (!agentSpec || !/^[a-f0-9-]{36}$/.test(workbenchInstance))) {
        throw new Error('A Workbench worker instance requires a compiled AgentSpec and a process identity.');
    }
    if (agentSpec && (!local || agent || workflow || sandboxCompose)) {
        throw new Error('--agent-spec requires a local worker without --agent, --workflow or --sandbox-compose.');
    }
    if (!agentSpec && approvedTools.length) throw new Error('--approve-tool requires --agent-spec.');
    if (!agent && !workflow && !agentSpec) {
        throw new Error('bahulam serve requires --agent <slug> or --workflow <name>');
    }

    const cwd = process.cwd();
    const compiled = agentSpec
        ? await (await import('../agents/agent-spec-local.mjs')).loadCompiledAgent({ artifact: agentSpec, approvedIds: approvedTools, cwd })
        : null;
    if (compiled) agent = compiled.orchestrator ? 'orchestrator' : compiled.agent.slug;
    if (sandboxCompose && (!local || agent !== 'worker')) throw new Error('--sandbox-compose requires a local Workbench worker.');
    const peerToken = local && readWorkbenchPeerToken();
    if (local && !peerToken) throw new Error('Run workbench init before starting a local A2A server.');
    if (controlPlane && (!local || workflow || (compiled ? compiled.orchestrator : !['orchestrator', 'worker'].includes(agent)))) {
        throw new Error('Managed A2A requires a local Workbench orchestrator or worker.');
    }
    const registeredAgent = (controlPlane || sandboxCompose) ? findLocalAgent(agent, port, host, Boolean(controlPlane),
        compiled ? 'repo-' + compiled.spec.scope.id : null) : null;
    const pin = compiled && controlPlane ? {
        definition_id: compiled.spec.metadata.id,
        definition_version: compiled.spec.metadata.version,
        definition_hash: compiled.spec.definitionHash,
        effective_tools: [...compiled.spec.tools.allow].sort(),
    } : null;
    if (pin && !sameAgentSpec(pin, registeredAgentSpec(registeredAgent.compiled_worker))) {
        throw new Error('Managed worker requires the approved AgentSpec from its registered Workbench root.');
    }
    const agentCard = buildAgentCard({ agent, workflow, host, port, local, managed: Boolean(controlPlane), spec: compiled?.spec });
    const managed = controlPlane
        ? createManagedRuntime(controlPlane, registeredAgent, { capabilities: agentCard.skills.map(skill => skill.id), agentSpec: pin })
        : null;
let observe = () => {};
    if (local && !workflow && (compiled || ['orchestrator', 'worker'].includes(agent))) {
        try {
            const discovered = compiled?.orchestrator ? { id: 'orchestrator' }
                : workbenchInstance ? { id: 'repo-' + compiled.spec.scope.id }
                : registeredAgent ?? findLocalAgent(agent, port, host, false, compiled?.agent.slug);
            observe = createRunJournal(discovered.id, managed ? 'managed' : sandboxCompose ? 'sandbox' : 'local');
        } catch {
            // Unregistered local servers can continue without a Workbench journal.
        }
    }
    if (preflightGateway) {
        if (!local) throw new Error('--preflight-gateway requires --local.');
        const preflight = await runGatewayTokenPreflight({ gatewayUrl: resolveGatewayUrl() });
        emit(`[bahulam:a2a] AC-B1 pre-flight: gateway=${preflight.gatewayReachable} token_valid=${preflight.tokenValid} (results only)`);
    }
    const sandboxManager = sandboxCompose && agent === 'worker' ? new SessionSandboxManager({ persistent: true }) : null;
    const modelOptions = serveModelOptions(local, host);
    // The direct provider can reject an omitted max_tokens before producing any
    // output. Use a conservative Workbench-only cap: the shipped catalog does
    // not include every configured provider model or account budget.
    if (local && (!controlPlane || compiled)) modelOptions.directMaxOutputTokens = 4096;
    const { PluginRegistry } = await import('../plugins/registry.mjs');
    const { listLocalWorkflows } = await import('../agents/workflow_scaffold.mjs');
    const toolExecutor = compiled?.executor || await createServeExecutor(new PluginRegistry().scan(), modelOptions, managed !== null);

    const taskStore = new InMemoryTaskStore();
    const cancelledSet = new Set();
    const compiledTasks = new Map();

    const executor = {
        async execute(requestContext, eventBus) {
            const { userMessage, taskId, contextId } = requestContext;
            const instruction = extractText(userMessage.parts);
            const events = serverEvents(eventBus, taskId, contextId);
            const { workbenchDispatchRef, ...publicMetadata } = userMessage.metadata || {};
            let attempt = null;
            let executionError = null;
            let failureKind = null;
            const modelUsage = { input_tokens: 0, output_tokens: 0, cost_usd: 0, model: null };
            let toolCalls = 0;
            const targetWorkerId = shortIdentifier(publicMetadata.workbenchWorkerId);
            const parentTaskId = shortIdentifier(publicMetadata.workbenchParentTaskId);
            const trace = (kind, fields) => observe(kind, { taskId, parentTaskId, definitionHash: compiled?.spec.definitionHash, ...fields });
            trace('task.submitted', { targetWorkerId, operation: publicMetadata.workbenchOperation === 'sandbox-exec' ? 'sandbox-exec' : 'delegate' });
            const signal = new AbortController();
            if (compiled) compiledTasks.set(taskId, signal);
            const check = () => {
                if (cancelledSet.has(taskId)) throw new AbortError('cancel requested');
                if (signal.signal.aborted) throw new AbortError('client aborted');
            };

            // Every A2A streaming turn begins with a task snapshot (submitted).
            events.submit(workbenchDispatchRef === undefined ? userMessage : { ...userMessage, metadata: publicMetadata });
            const finish = async (ok, output, usage, reportedToolCalls = toolCalls) => {
                if (attempt) {
                    try { await managed.record(attempt, ok ? 'completed' : 'failed'); }
                    catch (error) {
                        const artifactId = events.done(false, error.message, usage, reportedToolCalls);
                        trace('task.failed', { reason: 'event_not_acknowledged', hasArtifact: Boolean(artifactId), artifactId });
                        return;
                    }
                }
                const artifactId = events.done(ok, output, usage, reportedToolCalls);
                trace(ok ? 'task.completed' : 'task.failed', { reason: ok ? undefined : failureKind || 'execution_failed', hasArtifact: Boolean(artifactId), artifactId });
            };

            const operation = userMessage.metadata?.workbenchOperation;
            const authoring = operation === 'agent-spec-draft';
            const pluginAuthoring = operation === PLUGIN_DRAFT_OPERATION;
            const deadline = (compiled || authoring || pluginAuthoring) && setTimeout(() => signal.abort(),
                (compiled?.spec.limits.timeout_seconds ?? 90) * 1000);
            try {
                const workerId = userMessage.metadata?.workbenchWorkerId;
                if (pluginAuthoring && (!local || managed || workflow || agent !== 'orchestrator' || workerId !== undefined
                    || !readWorkbenchRegistry().some(row => row.id === 'orchestrator' && row.workbench_mode === 'local'
                        && row.agent_card_url === 'http://' + host + ':' + port + '/' + AGENT_CARD_PATH))) {
                    throw new Error('Plugin authoring requires the registered Local Workbench orchestrator.');
                }
                if (authoring && (!managed || agent !== 'orchestrator' || !workerId)) {
                    throw new Error('AgentSpec authoring requires a managed orchestrator and registered target root.');
                }
                if (compiled && !compiled.orchestrator && (workerId !== undefined || operation !== undefined)) {
                    throw new Error('A compiled local worker accepts direct tasks without Workbench routing metadata.');
                }
                if (operation !== undefined && operation !== 'sandbox-exec' && !authoring && !pluginAuthoring) throw new Error('Unknown Workbench operation.');
                if (compiled?.orchestrator && !pluginAuthoring && (workerId === undefined || operation !== undefined)) {
                    throw new Error('The compiled orchestrator accepts workbench delegate requests to registered repo workers.');
                }
                if (managed) {
                    attempt = await managed.claim({ dispatchRef: workbenchDispatchRef, taskId, instruction, workerId, operation });
                    await managed.record(attempt, 'started');
                    trace('task.authorized', { runId: attempt.runId, controlTaskId: attempt.taskId, attemptId: attempt.attemptId });
                } else if (workbenchDispatchRef !== undefined) {
                    throw new Error('This Workbench agent is not running in managed mode.');
                }
                trace('task.started');
                if (pluginAuthoring) {
                    const draft = await authorPluginPackage({ instruction, modelOptions, signal: signal.signal, taskId, cwd });
                    trace('plugin.package.proposed', { plugin: draft.name, pluginVersion: draft.version, pluginPackageHash: draft.digest });
                    await finish(true, JSON.stringify(draft), undefined, 1);
                    return;
                }
                if (authoring) {
                    const target = readWorkbenchRegistry().find(row => row.id === workerId && row.kind === 'repository');
                    if (!target) throw new Error('AgentSpec authoring target is not a registered repository.');
                    const draft = await createAgentSpecDrafter({
                        instruction, target, modelOptions, signal: signal.signal,
                        submit: candidate => managed.stageAgentSpec(attempt, candidate),
                    });
                    trace('agent.definition.proposed', { proposalId: draft.proposal_id, targetWorkerId: target.id,
                        definitionHash: draft.draft.agent_spec.definition_hash });
                    await finish(true, JSON.stringify(draft), undefined, 1);
                    return;
                }
                if (workerId !== undefined) {
                    if (!local || agent !== 'orchestrator') throw new Error('Workbench delegation requires the local orchestrator.');
                    const worker = readWorkbenchRegistry().find(entry => entry.id === workerId && entry.kind === 'repository');
                    if (!worker?.agent_card_url) throw new Error('The requested Workbench worker is not registered.');
                    const dispatchRef = managed ? await managed.authorizeDelegation(attempt, workerId, instruction, operation) : undefined;
                    check();
                    trace('handoff.sent', { targetWorkerId: worker.id });
                    let receipt;
                    let delegatedUsage = null;
                    let delegatedToolCalls = 0;
                    const output = await RemoteTriggerTool.call({ endpoint: worker.agent_card_url, task: instruction, protocol: 'a2a', operation,
                        dispatchRef, parentTaskId: taskId, ...(compiled?.orchestrator ? { signal: signal.signal } : {}), onTask: task => { receipt = task; }, onUsage: usage => { delegatedUsage = usage; },
                        onToolCalls: count => { delegatedToolCalls = count; } });
                    check();
                    const ok = !output.startsWith('A2A error:');
                    trace(ok ? 'handoff.returned' : 'handoff.failed', { targetWorkerId: worker.id, ...receipt });
                    if (!ok) failureKind = 'handoff_failed';
                    await finish(ok, output, delegatedUsage, delegatedToolCalls);
                    return;
                }
                if (operation === 'sandbox-exec') {
                    if (!sandboxCompose) throw new Error('Use workbench exec with a sandbox-enabled worker.');
// Typed route (wrapper-exec-response/v1): the session sandbox
                    // manager returns the typed evidence record the loop reasons
                    // over — F.status is typed {pass,fail,not-run,unsupported}.
                    const agentRow = registeredAgent ?? { id: `repo-${realpathSync(cwd).split('/').join('-')}`, agent_slug: 'worker' };
                    publishRecord(RECORDS.D_A2A_MESSAGE, a2aMessageRecord({
                        fromAgent: 'orchestrator', toAgent: agentRow.agent_slug,
                        messagePayload: { task: instruction, operation },
                    }));
                    const evidence = await runSandboxCommand({
                        cwd,
                        composeFile: sandboxCompose,
                        command: instruction,
                        signal: signal.signal,
                        manager: sandboxManager,
                        agentId: agentRow.id,
                        agentSlug: agentRow.agent_slug,
                        parentMessageId: contextId ?? null,
                    });
                    check();
                    const typedOk = evidence.status === 'pass';
                    // AC-3: the registry row carries the session sandbox_id for
                    // this agent (exactly one session sandbox per agent, Q4=B).
                    if (evidence.sandbox_id) {
                        try {
                            const { registry, touched } = updateRegistryRow(defaultRegistryPath(), row => row.id === agentRow.id, row => ({
                                sandbox_id: evidence.sandbox_id,
                                health_last_verified: new Date().toISOString(),
                            }));
                            if (touched) writeAgentRegistry(registry);
                        } catch { /* registry write is best-effort; never fails the exec result */ }
                    }
                    publishRecord(RECORDS.D_A2A_MESSAGE, a2aMessageRecord({
                        fromAgent: agentRow.agent_slug, toAgent: 'orchestrator',
                        messagePayload: { status: evidence.status, exit_code: evidence.exit_code },
                    }));
                    await finish(typedOk, JSON.stringify(evidence));
                    return;
                }
                const taskTools = compiled && {
                    ...toolExecutor,
                    execute: (name, args) => toolExecutor.execute(name, args, {
                        signal: signal.signal,
                        taskId,
                        definitionHash: compiled.spec.definitionHash,
                        ...(managed && { managedPatch: {
                            dispatchRef: attempt.dispatchRef, rootId: registeredAgent.id,
                            submit: proposal => managed.stagePatch(attempt, proposal),
                        } }),
                        async delegate({ endpoint, task }) {
                            check();
                            if (publicMetadata.workbenchWorkerHandoff) {
                                throw new Error('A compiled Workbench worker may perform one peer handoff per task chain');
                            }
                            const worker = readWorkbenchRegistry().find(row => row.agent_card_url === endpoint && row.kind === 'repository');
                            const card = worker?.agent_card_url && new URL(worker.agent_card_url);
                            if ((worker?.workbench_mode === 'managed') !== Boolean(managed) || !card || card.protocol !== 'http:'
                                || card.hostname !== '127.0.0.1' || !card.port || Number(card.port) === port
                                || card.username || card.password || card.search || card.hash
                                || card.pathname !== '/' + AGENT_CARD_PATH) {
                                throw new Error('Select another registered Workbench repository worker using the same mode');
                            }
                            const dispatchRef = managed
                                ? await managed.authorizeDelegation(attempt, worker.id, task, undefined, true) : undefined;
                            trace('handoff.sent', { targetWorkerId: worker.id });
                            let receipt;
                            const output = await RemoteTriggerTool.call({ endpoint: card.href, task, protocol: 'a2a',
                                parentTaskId: taskId, workerHandoff: true, dispatchRef, signal: signal.signal, onTask: result => { receipt = result; } });
                            check();
                            const success = !output.startsWith('A2A error:');
                            trace(success ? 'handoff.returned' : 'handoff.failed', { targetWorkerId: worker.id, ...receipt });
                            return { success, output };
                        },
                    }),
                };
                const outcome = await dispatch({
                    type: 'invoke',
                    source: 'a2a:serve',
                    target: agent ? { kind: 'agent', slug: agent, ...(compiled ? { agent: compiled.agent } : {}) } : { kind: 'workflow', slug: workflow },
                    params: { instruction },
                    channel: 'local',
                    substrate: 'direct',
                    signal: signal.signal,
                }, {
                    toolExecutor: taskTools || toolExecutor,
                    listRunnables: () => toolExecutor.listRunnables(),
                    listLocalWorkflows: () => listLocalWorkflows(cwd),
                    renderEvent: (event) => {
                        if (event.type === 'error') executionError = event.data?.message || 'Agent execution failed';
                        if (event.type === 'tool_call' || event.type === 'tool_done') {
                            if (event.type === 'tool_call') toolCalls += 1;
                            const { tool, call_id, duration_ms, success, args, agent: delegatedAgent, _mcp_server: mcpServer,
                                _plugin: plugin, toolId, toolProvider, toolProviderVersion, toolSchemaHash, sandboxId, revision, patchId, patchHash, pluginPackageHash } = event.data || {};
                            const toolName = tool?.toLowerCase();
                            trace(event.type === 'tool_call' ? 'tool.started' : 'tool.finished', {
                                tool: shortIdentifier(tool), callId: shortIdentifier(call_id), durationMs: numberOrNull(duration_ms),
                                success: typeof success === 'boolean' ? success : undefined,
                                skill: toolName === 'skill' || toolName === 'skill_view' ? shortIdentifier(args?.skill || args?.name) : undefined,
                                subagent: toolName === 'delegate' ? shortIdentifier(delegatedAgent?.slug || args?.agent || args?.slug || args?.name || args?.sub_agent) : undefined,
                                mcpServer: shortIdentifier(mcpServer),
                                ...(compiled ? { plugin: shortIdentifier(plugin), toolId, toolProvider, toolProviderVersion, toolSchemaHash, sandboxId, revision, patchId, patchHash, pluginPackageHash } : {}),
                            });
                            if (event.type === 'tool_done') traceDocumentTools(trace, event.data);
                        }
                        events.render(event, check);
                    },
                    onInstructionFiles: files => trace('context.instructions', {
                        files: files.map(file => ({ path: file.path, hash: file.hash })),
                    }),
                    onModelUsage: ({ requestedModel, reportedModel, usage, cache }) => {
                        accumulateModelUsage(modelUsage, { requestedModel, reportedModel, usage });
                        return trace('model.response', {
                            requestedModel: shortIdentifier(requestedModel), reportedModel: shortIdentifier(reportedModel),
                            inputTokens: numberOrNull(usage?.input_tokens), outputTokens: numberOrNull(usage?.output_tokens),
                            cacheReadTokens: numberOrNull(cache?.read), cacheWriteTokens: numberOrNull(cache?.write),
                            cachePromptTokens: numberOrNull(cache?.prompt), costUsd: numberOrNull(usage?.cost),
                        });
                    },
                    ...modelOptions,
                    sessionId: `a2a_${taskId}`,
                    defaultModel: null,
                    cwd,
                    sandbox: sandboxManager ? {
                        manager: sandboxManager,
                        composeFile: sandboxCompose,
                        cwd,
                        agentId: (registeredAgent ?? {}).id ?? null,
                        agentSlug: (registeredAgent ?? {}).agent_slug ?? 'worker',
                    } : undefined,
                });

                if (!outcome.dispatched) {
                    if (managed) await finish(false, outcome.reason || 'agent not found');
                    else { trace('task.failed', { reason: 'agent_not_found' }); events.fail(outcome.reason || 'agent not found'); }
                    return;
                }
                const result = outcome.result || {};
                const ok = !executionError && result.status !== 'failed' && result.success !== false;
                await finish(ok, executionError || result.output || '', usageSnapshot(modelUsage));
            } catch (err) {
                if (err?.name === 'AbortError') {
                    trace('task.canceled');
                    events.cancel();
                } else {
                    await finish(false, err?.message || String(err));
                }
            } finally {
                if (deadline) clearTimeout(deadline);
                if (compiled) {
                    compiledTasks.delete(taskId);
                    cancelledSet.delete(taskId);
                }
            }
        },
        async cancelTask(taskId) {
            if (managed) throw new Error('Managed cancellation must be authorized by the Control Plane.');
            cancelledSet.add(taskId);
            compiledTasks.get(taskId)?.abort();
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
    if (local && !managed) {
        app.get('/_bahulam/workbench/ready', (_req, res) => res.json({
            instance: workbenchInstance, definitionHash: compiled?.spec.definitionHash ?? null,
        }));
        if (workbenchInstance) {
            app.post('/_bahulam/workbench/retire', (req, res) => {
                if (req.get('X-Bahulam-Worker-Instance') !== workbenchInstance) return res.sendStatus(409);
                res.once('finish', () => server.close());
                return res.sendStatus(204);
            });
        }
    }
    app.use(jsonRpcHandler({ requestHandler, userBuilder: UserBuilder.noAuthentication }));

    let server;
    return new Promise((resolve, reject) => {
        server = app.listen(port, host, async () => {
            if (managed) {
                try {
                    const identity = await managed.register();
                    try {
                        const { registry, touched } = updateRegistryRow(
                            defaultRegistryPath(),
                            row => row.id === identity.agentId,
                            () => ({
                                managed: true,
                                process_instance_id: identity.processInstanceId,
                                runtime_status: identity.status,
                                runtime_observed_at: identity.observedAt,
                                capabilities: identity.capabilities,
                            }),
                        );
                        if (touched) writeAgentRegistry(registry);
                    } catch { /* local journal is a cache; successful CP registration stands */ }
                }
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
        server.once('close', () => {
            // Q4=B: session sandboxes are destroyed at agent stop (AC-18).
            if (sandboxManager) sandboxManager.stopAll();
        });
        // Prompt teardown on signal: close the persistent wrapper + HTTP server
        // immediately (otherwise the persistent `docker compose run` child is
        // orphaned until stdin EOF propagates after the parent exits).
        const shutdown = () => {
            try { if (sandboxManager) sandboxManager.stopAll(); } catch { /* best-effort */ }
            try { server.close(); } catch { /* not listening */ }
        };
        for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(sig, shutdown);
    });
}

function shortIdentifier(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9_./:@+\-%]{1,160}$/.test(value) ? value : undefined;
}

function numberOrNull(value) {
    return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Accumulate one `onModelUsage` notification into the per-turn meter. */
function accumulateModelUsage(acc, { requestedModel, reportedModel, usage }) {
    const input = numberOrNull(usage?.input_tokens);
    const output = numberOrNull(usage?.output_tokens);
    const cost = numberOrNull(usage?.cost);
    if (input !== null) acc.input_tokens += input;
    if (output !== null) acc.output_tokens += output;
    if (cost !== null) acc.cost_usd += cost;
    const model = reportedModel || requestedModel || usage?.model;
    if (typeof model === 'string' && model) acc.model = model;
    return acc;
}

/** Return the canonical `{ input_tokens, output_tokens, cost_usd, model }` snapshot, or undefined. */
function usageSnapshot(acc) {
    if (!acc) return undefined;
    const input = acc.input_tokens || 0;
    const output = acc.output_tokens || 0;
    const costUsd = acc.cost_usd || 0;
    if (!input && !output && !costUsd && !acc.model) return undefined;
    return {
        input_tokens: input,
        output_tokens: output,
        cost_usd: costUsd,
        ...(acc.model ? { model: acc.model } : {}),
    };
}

function findLocalAgent(agent, port, host, managed = false, compiledId = null) {
    const kind = agent === 'worker' || compiledId ? 'repository' : 'orchestrator';
    const root = kind === 'repository' ? realpathSync(process.cwd()) : null;
    const cardUrl = buildAgentCard({ agent, host, port }).supportedInterfaces[0].url;
    const mode = managed ? 'managed' : 'local';
    const registered = readWorkbenchRegistry().find(entry => {
        const route = entry.routes?.[mode] || entry.agent_card_url;
        return entry.kind === kind && (!compiledId || entry.id === compiledId) && (!root || entry.project_root === root)
            && new URL(route).origin === new URL(cardUrl).origin;
    });
    if (!registered) throw new Error('Start the Workbench agent from its registered root on its assigned endpoint.');
    return { ...registered, agent_card_url: registered.routes?.[mode] || registered.agent_card_url };
}

/** Map an agent/workflow target to the A2A agent-card shape (v1.0). */
export function buildAgentCard({ agent, workflow, host = '127.0.0.1', port = 8777, local = false, managed = false, spec = null }) {
    const name = agent ? `Bahulam agent:${agent}` : `Bahulam workflow:${workflow}`;
    const desc = agent
        ? `Bahulam agent '${agent}' (npm-installed, A2A peer). Handles tasks autonomously via its sub-agent setup.`
        : `Bahulam workflow '${workflow}' (npm-installed, A2A peer).`;
    const entry = spec ? {
        capabilities: { streaming: spec.runtime.capabilities.includes('streaming'), pushNotifications: false, extendedAgentCard: false,
            extensions: ['bahulam:agent-spec-sha256:' + spec.definitionHash] },
        skills: spec.skills,
    } : agentSkills(agent, workflow);
    const card = {
        name: spec?.metadata.name || name,
        description: spec?.metadata.description ?? desc,
        supportedInterfaces: [{
            url: `http://${host}:${port}/`,
            protocolBinding: 'JSONRPC',
            tenant: '',
            protocolVersion: A2A_PROTOCOL_VERSION,
        }],
        provider: { organization: 'Bahulam', url: 'https://bahulam.ai' },
        version: spec ? String(spec.metadata.version) : '1.0.0',
        capabilities: local ? {
            ...entry.capabilities,
            extensions: [...new Set([
                ...(entry.capabilities.extensions || []),
                'workbench:local',
                ...(managed ? ['workbench:managed'] : []),
            ])],
        } : entry.capabilities,
        securitySchemes: {},
        securityRequirements: [],
        defaultInputModes: ['text'],
        defaultOutputModes: ['text'],
        skills: entry.skills,
        documentationUrl: '',
        signatures: [],
    };
    // GAP-13: C_agent_card emission — skills[] + capabilities as the card ships.
    publishRecord(RECORDS.C_AGENT_CARD, {
        agent_slug: agent ?? workflow ?? 'serve',
        skills: card.skills,
        capabilities: card.capabilities,
    });
    return card;
}

/** AC-9: non-empty skills[] ({id, name, tags?}) + real capabilities per agent. */
function agentSkills(agent, workflow) {
    if (agent === 'worker') {
        return {
            capabilities: {
                streaming: true, pushNotifications: false,
                extensions: ['workbench:repository-agent', 'workbench:sandbox-exec'], extendedAgentCard: false,
            },
            skills: [
                { id: 'repository.inspect', name: 'Repository inspection', tags: ['read', 'search', 'code-graph'] },
                { id: 'repository.change', name: 'Repository change', tags: ['write', 'edit'] },
                { id: 'sandbox.exec', name: 'Sandbox execution', tags: ['opensandbox', 'isolation', 'worker'] },
                { id: 'a2a.send-message', name: 'A2A messaging', tags: ['delegate', 'peer'] },
            ],
        };
    }
    if (agent === 'orchestrator') {
        return {
            capabilities: {
                streaming: true, pushNotifications: false,
                extensions: ['workbench:coordinate', 'workbench:delegate'], extendedAgentCard: false,
            },
            skills: [
                { id: 'workbench.coordinate', name: 'Workbench coordination', tags: ['route', 'plan'] },
                { id: 'a2a.route', name: 'A2A routing', tags: ['remote-trigger', 'worker'] },
                { id: 'workbench.status', name: 'Workstation status', tags: ['probe', 'health'] },
            ],
        };
    }
    return {
        capabilities: { streaming: true, pushNotifications: false, extensions: ['bahulam:workflow'], extendedAgentCard: false },
        skills: [
            { id: `workflow.${workflow ?? 'serve'}`, name: `Bahulam workflow '${workflow ?? 'serve'}'`, tags: ['workflow'] },
        ],
    };
}

const MAX_D_PAYLOAD_JSON_BYTES = 4096;

function a2aMessageRecord({ messageId = null, responseToMessageId = null, fromAgent = null, toAgent = null, messagePayload = null }) {
    let payloadJson = null;
    if (messagePayload !== null && messagePayload !== undefined) {
        payloadJson = JSON.stringify(messagePayload);
        if (Buffer.byteLength(payloadJson, 'utf8') > MAX_D_PAYLOAD_JSON_BYTES) {
            payloadJson = JSON.stringify({ truncated: true, note: 'D_a2a_message payload_json capped at 4KiB (GAP-09)' });
        }
    }
    return {
        message_id: messageId ?? randomUUID(),
        response_to_message_id: responseToMessageId,
        from_agent: fromAgent,
        to_agent: toAgent,
        payload_json: payloadJson,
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
                return;
            }
            // M3: stream tool-call lifecycle + intermediate content so the
            // session TUI can render live per-step progress (not just the
            // final answer). detail is a JSON payload the client parses.
            if (type === 'tool_call' || type === 'tool_done' || type === 'content') {
                check();
                let detail = String(ev?.message || ev?.detail || '');
                try { detail = JSON.stringify(ev?.data ?? {}); } catch { /* not serializable — keep string */ }
                eventBus.publish(AgentEvent.statusUpdate({
                    ...base,
                    status: { state: TaskState.TASK_STATE_WORKING, timestamp: new Date().toISOString(), message: undefined },
                    metadata: { marker: type, detail },
                }));
            }
        },
        done(ok, output, usage, toolCalls = 0) {
            const artifactId = output ? crypto.randomUUID() : undefined;
            if (output) {
                eventBus.publish(AgentEvent.artifactUpdate({
                    ...base,
                    artifact: {
                        artifactId,
                        name: 'Result',
                        description: 'Agent result',
                        parts: [{ content: { $case: 'text', value: output }, metadata: undefined, filename: '', mediaType: 'text/plain' }],
                        metadata: { ...(usage ? { usage } : {}), tool_calls: toolCalls },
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
    const openRouterKey = process.env.OPENROUTER_API_KEY || null;
    const anthropicKey = process.env.ANTHROPIC_API_KEY || null;
    if (!local) {
        // Non-local `serve` uses direct provider credentials. Workbench local
        // agents always use the configured Bahulam Gateway, even when a
        // provider key is present in the shell environment.
        return { modelTransport: 'direct', credentials: { apiKey: anthropicKey, openRouterKey } };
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
    const opts = { agent: null, workflow: null, port: 8777, host: '127.0.0.1', approvedTools: [] };
    let useControlPlane = false;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--agent') opts.agent = argv[++i];
        else if (a === '--agent-spec') {
            opts.agentSpec = argv[++i];
            if (!opts.agentSpec || opts.agentSpec.startsWith('--')) throw new Error('--agent-spec requires a compiled JSON path.');
        }
        else if (a === '--workbench-instance') {
            opts.workbenchInstance = argv[++i];
            if (!opts.workbenchInstance) throw new Error('--workbench-instance requires a process identity.');
        }
        else if (a === '--approve-tool') {
            const tool = argv[++i];
            if (!tool || tool.startsWith('--')) throw new Error('--approve-tool requires a namespaced tool ID.');
            opts.approvedTools.push(tool);
        }
        else if (a === '--workflow') opts.workflow = argv[++i];
        else if (a === '--port' || a === '-p') opts.port = Number(argv[++i]);
        else if (a === '--host') opts.host = argv[++i];
        else if (a === '--local') opts.local = true;
        else if (a === '--preflight-gateway') opts.preflightGateway = true;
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
