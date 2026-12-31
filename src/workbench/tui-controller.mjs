import { TurnFollowups } from '../core/followups.mjs';
import { createHash } from 'node:crypto';
import { readRecentRunEvents } from '../factory/run-journal.mjs';
import { readWorkbenchRegistry } from '../tools/remote-trigger.mjs';
import { resolveWorkbenchTask } from './task-routing.mjs';
import {
    createWorkbenchJournalTailer,
    describeWorkbenchAgent,
    probeWorkbenchAgentCard,
} from './observer.mjs';

function shortId(value) {
    const str = String(value || '');
    return str.length > 12 ? str.slice(0, 12) : str;
}

function parseDetail(detail) {
    if (!detail) return {};
    if (typeof detail === 'object') return detail;
    try { return JSON.parse(detail) || {}; } catch { return {}; }
}

export function normalizeWorkbenchUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const input = Number(usage.input_tokens ?? usage.prompt_tokens ?? usage.input ?? 0) || 0;
    const output = Number(usage.output_tokens ?? usage.completion_tokens ?? usage.output ?? 0) || 0;
    const total = Number(usage.total_tokens ?? usage.total ?? (input + output)) || (input + output);
    const costRaw = usage.cost_usd ?? usage.cost ?? usage.estimated_cost_usd;
    const cost = Number.isFinite(Number(costRaw)) ? Number(costRaw) : undefined;
    const model = typeof usage.model === 'string' && usage.model.trim() ? usage.model.trim() : undefined;
    if (input === 0 && output === 0 && total === 0 && cost === undefined && !model) return null;
    return { input, output, total, cost, model };
}

export function buildTopologyPlanItems(entries) {
    const items = [];
    for (const entry of entries.values()) {
        const state = entry.health === 'offline' ? 'failed' : (entry.status === 'working' ? 'in_progress' : 'done');
        const portPart = entry.port ? ` (:${entry.port})` : '';
        const rolePart = entry.isOrchestrator
            ? `${entry.mode} · ${entry.health}`
            : `${entry.isCompiled ? 'compiled' : 'worker'}${entry.accessShort ? ` · ${entry.accessShort}` : ''} · ${entry.health}`;
        items.push(`[${state}] ${entry.label}${portPart} · ${rolePart}`);
    }
    if (!items.length) items.push('[pending] No A2A agents registered');
    return items.slice(0, 5);
}

export function formatAgentsReport(entries, mode) {
    const lines = [`Workbench mode: ${mode === 'managed' ? 'Managed' : 'Local'} · ${entries.size} A2A agent(s)`, ''];
    for (const entry of entries.values()) {
        const prefix = entry.isOrchestrator ? '●' : '  ├─';
        const kind = entry.isOrchestrator ? 'orchestrator' : (entry.isCompiled ? 'compiled' : 'worker');
        const access = entry.isOrchestrator ? '' : ` · ${entry.access}`;
        const route = entry.route ? ` · ${entry.route}` : '';
        lines.push(`${prefix} ${entry.label} [${entry.id}] — ${entry.health} (${kind}${access})${route}`);
        if (entry.isCompiled && entry.compiled) {
            const hash = entry.compiled.definition_hash ? ` · sha256:${entry.compiled.definition_hash.slice(0, 12)}` : '';
            lines.push(`     spec: ${entry.compiled.definition_id}@v${entry.compiled.definition_version ?? '?'}${hash}`);
        }
        if (entry.skills.length) {
            lines.push(`     skills: ${entry.skills.join(', ')}`);
        }
        if (entry.root) {
            lines.push(`     root: ${entry.root}`);
        }
    }
    return lines.join('\n');
}

export function formatRecentLogs(events, filter = '') {
    const needle = String(filter || '').trim().toLowerCase();
    const filtered = needle
        ? events.filter(ev =>
            String(ev.agentId || '').toLowerCase().includes(needle)
            || String(ev.taskId || '').toLowerCase().includes(needle)
            || String(ev.kind || '').toLowerCase().includes(needle)
            || String(ev.tool || '').toLowerCase().includes(needle))
        : events;
    const recent = filtered.slice(-18);
    if (!recent.length) return needle ? `No recent Workbench events matching "${filter}".` : 'No recent Workbench events recorded.';
    return recent.map(ev => {
        const ts = typeof ev.time === 'string' && ev.time.length >= 19 ? ev.time.slice(11, 19) : '';
        const detail = [
            ev.targetWorkerId && `→ ${ev.targetWorkerId}`,
            ev.tool && `tool=${ev.tool}`,
            ev.subagent && `subagent=${ev.subagent}`,
            ev.state && `state=${ev.state}`,
            ev.reason,
        ].filter(Boolean).join(' · ');
        return `${ts}  ${ev.agentId || '-'}  ${ev.kind || '-'}${ev.taskId ? `  ${shortId(ev.taskId)}` : ''}${detail ? `  ${detail}` : ''}`;
    }).join('\n');
}

/**
 * Shared Workbench A2A controller used by the main Code CLI REPL (`repl.mjs`)
 * when running in Workbench mode. Owns A2A topology state, live journal tailing,
 * Agent Card health probes, and per-turn A2A delegation events while delegating
 * all slash commands, `/resume`, `/login`, `/model`, etc. to the shared REPL.
 */
export function createWorkbenchTuiController({
    workbench,
    emit,
    readRegistry = readWorkbenchRegistry,
    readLogs = readRecentRunEvents,
    probeCard = probeWorkbenchAgentCard,
    startTailer = createWorkbenchJournalTailer,
    observeJournal = true,
} = {}) {
    const repos = workbench.repos || [];
    const workersByHash = workbench.workersByHash || new Map();
    const workersByName = workbench.workersByName || new Map();
    const mode = workbench.mode || 'local';
    const modeLabel = mode === 'managed' ? 'Managed' : 'Local';
    const cwd = workbench.cwd || process.cwd();
    const orchestrator = workbench.orchestrator || null;

    const agentEntries = new Map();
    const activeToolCalls = new Map();
    const perAgentUsage = new Map();
    let attached = false;
    let processing = false;
    let activeTurnId = null;
    let activeWorkerId = null;
    let activeController = null;
    let activeFollowups = null;
    let turnNumber = 0;
    let tailer = null;

    const emitEvent = (type, data, { agentId = 'main', parentAgentId = null, turnId = activeTurnId } = {}) => {
        if (!attached) return;
        emit?.({
            type,
            data: {
                ...data,
                ...(agentId ? { agent_id: agentId } : {}),
                ...(parentAgentId ? { parent_agent_id: parentAgentId } : {}),
                ...(turnId ? { turn_id: turnId } : {}),
            },
        }, { turnId });
    };

    const sendTopologyPlan = () => {
        if (!attached || processing) return;
        emitEvent('plan', { items: buildTopologyPlanItems(agentEntries) }, { turnId: null });
    };

    const syncAgentEntry = (row, { repo = null, card = null, forceSpawn = false } = {}) => {
        const described = describeWorkbenchAgent(row, { repo, card, mode });
        const existing = agentEntries.get(described.id);
        const merged = existing
            ? {
                ...existing,
                ...described,
                status: existing.status === 'working' ? 'working' : described.health,
                skills: card ? described.skills : existing.skills,
                health: card ? described.health : existing.health,
            }
            : { ...described, status: described.health };
        agentEntries.set(merged.id, merged);

        if (attached) {
            if (!existing || forceSpawn) {
                emitEvent('agent_spawned', {
                    agent_id: merged.id,
                    type: merged.label,
                    task: merged.summary,
                }, { agentId: merged.id, parentAgentId: merged.parentId, turnId: null });
            }
            emitEvent('agent_status', {
                agent_id: merged.id,
                status: merged.status === 'working' ? 'working' : (merged.health === 'offline' ? 'offline' : 'online'),
                type: merged.label,
                task: merged.summary,
            }, { agentId: merged.id, parentAgentId: merged.parentId, turnId: null });
        }
        return merged;
    };

    const populateAgentsFromRegistry = (rows, { forceSpawn = false } = {}) => {
        const repoByHash = new Map(repos.map(repo => [repo.hash, repo]));
        const sessionIds = workbench.sessionWorkerIds && new Set(workbench.sessionWorkerIds);
        const list = (Array.isArray(rows) ? rows : []).filter(row =>
            !sessionIds || row.id === 'orchestrator' || sessionIds.has(row.id));
        const orchRow = list.find(row => row.id === 'orchestrator')
            || (orchestrator ? { id: orchestrator.id || 'orchestrator', agent_card_url: orchestrator.agent_card_url, routes: orchestrator.routes, workbench_mode: mode } : null)
            || { id: 'orchestrator', workbench_mode: mode };
        syncAgentEntry(orchRow, { forceSpawn });

        const seenWorkers = new Set();
        for (const repo of repos) {
            const worker = workersByHash.get(repo.hash) ?? workersByName.get(repo.name);
            if (!worker) continue;
            seenWorkers.add(worker.id);
            const fullRow = list.find(row => row.id === worker.id) || { ...worker, project_root: worker.project_root || repo.root };
            syncAgentEntry(fullRow, { repo, forceSpawn });
        }
        for (const row of list) {
            if (!row?.id || row.id === 'orchestrator' || seenWorkers.has(row.id)) continue;
            if (row.kind !== 'repository' && !row.compiled_worker) continue;
            seenWorkers.add(row.id);
            syncAgentEntry(row, { repo: row.project_hash ? repoByHash.get(row.project_hash) : null, forceSpawn });
        }
        sendTopologyPlan();
    };

    const probeAllAgents = async () => {
        const targets = [...agentEntries.values()].filter(entry => entry.route);
        if (!targets.length) return;
        await Promise.all(targets.map(async entry => {
            const card = await probeCard(entry.route);
            const current = agentEntries.get(entry.id);
            if (!current) return;
            current.health = card.status;
            if (card.skills?.length) current.skills = card.skills;
            const updated = describeWorkbenchAgent(
                {
                    id: current.id,
                    workbench_mode: current.mode,
                    access: current.access,
                    agent_card_url: current.route,
                    project_root: current.root,
                    compiled_worker: current.compiled,
                },
                { repo: current.root ? { root: current.root, name: current.label } : null, card, mode },
            );
            current.summary = updated.summary;
            if (current.status !== 'working') {
                current.status = card.ok ? 'online' : 'offline';
                emitEvent('agent_status', {
                    agent_id: current.id,
                    status: current.status,
                    type: current.label,
                    task: current.summary,
                }, { agentId: current.id, parentAgentId: current.parentId, turnId: null });
            }
        }));
        sendTopologyPlan();
    };

    const emitToolLifecycle = ({ phase, callId, toolName, workerId, ok = true, durationMs = 0, summary = '', args = null }) => {
        const targetId = workerId || activeWorkerId || 'orchestrator';
        const entry = agentEntries.get(targetId);
        const parentId = entry?.parentId || 'orchestrator';
        const resolvedCallId = callId || `${targetId}:${toolName}`;
        if (phase === 'start') {
            if (activeToolCalls.has(resolvedCallId)) return;
            activeToolCalls.set(resolvedCallId, { toolName, agentId: targetId, startedAt: Date.now() });
            emitEvent('tool_call', {
                call_id: resolvedCallId,
                tool_id: resolvedCallId,
                tool: toolName,
                name: toolName,
                ...(args ? { args } : {}),
            }, { agentId: targetId, parentAgentId: parentId });
            emitEvent('tool_started', {
                tool_id: resolvedCallId,
            }, { agentId: targetId, parentAgentId: parentId });
            return;
        }
        const existing = activeToolCalls.get(resolvedCallId);
        if (!existing) {
            emitEvent('tool_call', { call_id: resolvedCallId, tool_id: resolvedCallId, tool: toolName, name: toolName }, { agentId: targetId, parentAgentId: parentId });
            emitEvent('tool_started', { tool_id: resolvedCallId }, { agentId: targetId, parentAgentId: parentId });
        }
        activeToolCalls.delete(resolvedCallId);
        emitEvent('tool_done', {
            call_id: resolvedCallId,
            tool_id: resolvedCallId,
            tool: toolName,
            success: ok,
            ok,
            duration_ms: durationMs || (existing ? Date.now() - existing.startedAt : 0),
            summary: summary || `${toolName} ${ok ? 'completed' : 'failed'}`,
        }, { agentId: targetId, parentAgentId: parentId });
    };

    const handleJournalEvent = (event) => {
        if (!attached || !event || typeof event !== 'object') return;
        const kind = event.kind;
        const agentId = event.agentId;
        if (kind === 'agent.online' && agentId) {
            const entry = agentEntries.get(agentId);
            if (entry && entry.status !== 'working') {
                entry.health = 'online';
                entry.status = 'online';
                emitEvent('agent_status', { agent_id: agentId, status: 'online', task: entry.summary }, { agentId, parentAgentId: entry.parentId, turnId: null });
                sendTopologyPlan();
            }
            return;
        }
        if (kind === 'handoff.sent') {
            const targetId = event.targetWorkerId;
            const targetEntry = targetId ? agentEntries.get(targetId) : null;
            const targetLabel = targetEntry?.label || targetId || 'worker';
            const orch = agentEntries.get('orchestrator');
            if (orch) {
                orch.status = 'working';
                emitEvent('agent_status', {
                    agent_id: 'orchestrator',
                    status: 'working',
                    task: `Handoff → ${targetLabel}`,
                }, { agentId: 'orchestrator', parentAgentId: 'main' });
            }
            if (targetEntry) {
                targetEntry.status = 'working';
                emitEvent('agent_status', {
                    agent_id: targetEntry.id,
                    status: 'working',
                    task: `A2A task ${shortId(event.taskId || event.childTaskId || '')}`.trim(),
                }, { agentId: targetEntry.id, parentAgentId: targetEntry.parentId });
            }
            emitEvent('plan', {
                items: [
                    `[done] Dispatch (${modeLabel})`,
                    `[in_progress] Orchestrator → ${targetLabel}`,
                    '[pending] Collect worker evidence',
                ],
            });
            return;
        }
        if (kind === 'handoff.returned' || kind === 'handoff.failed') {
            const ok = kind === 'handoff.returned';
            const targetId = event.targetWorkerId;
            const targetEntry = targetId ? agentEntries.get(targetId) : null;
            const targetLabel = targetEntry?.label || targetId || 'worker';
            if (targetEntry && !processing) {
                targetEntry.status = ok ? 'online' : 'failed';
                emitEvent('agent_status', {
                    agent_id: targetEntry.id,
                    status: targetEntry.status,
                    task: targetEntry.summary,
                }, { agentId: targetEntry.id, parentAgentId: targetEntry.parentId });
            }
            emitEvent('plan', {
                items: [
                    `[done] Dispatch (${modeLabel})`,
                    `[${ok ? 'done' : 'failed'}] Orchestrator → ${targetLabel}`,
                    `[${ok ? 'done' : 'failed'}] ${ok ? 'Evidence returned' : (event.reason || 'Handoff failed')}`,
                ],
            });
            return;
        }
        if (kind === 'tool.started' || kind === 'tool.finished') {
            const toolName = String(event.tool || 'tool');
            const targetId = agentId || activeWorkerId || 'orchestrator';
            const callId = event.callId || event.call_id || `journal:${event.taskId || 'live'}:${targetId}:${toolName}`;
            emitToolLifecycle({
                phase: kind === 'tool.started' ? 'start' : 'finish',
                callId,
                toolName,
                workerId: targetId,
                ok: event.ok !== false && event.success !== false,
                durationMs: Number(event.durationMs ?? event.duration_ms) || 0,
            });
            return;
        }
        if (kind === 'subagent.started' && event.subagentRunId) {
            const parentId = agentId || activeWorkerId || 'orchestrator';
            const subId = String(event.subagentRunId);
            emitEvent('agent_spawned', {
                agent_id: subId,
                type: String(event.subagent || 'Specialist'),
                task: `Specialist via ${agentEntries.get(parentId)?.label || parentId}`,
            }, { agentId: subId, parentAgentId: parentId });
            return;
        }
        if ((kind === 'subagent.completed' || kind === 'subagent.failed' || kind === 'subagent.canceled') && event.subagentRunId) {
            const parentId = agentId || activeWorkerId || 'orchestrator';
            const subId = String(event.subagentRunId);
            const ok = kind === 'subagent.completed';
            emitEvent('agent_finished', {
                agent_id: subId,
                ok,
                report: event.summary || (ok ? 'Specialist completed.' : `Specialist ${kind.split('.')[1]}.`),
                ...(ok ? {} : { error: event.reason || kind }),
            }, { agentId: subId, parentAgentId: parentId });
        }
    };

    // Seed initial registry state so `/agents` works even before Rust TUI attaches.
    populateAgentsFromRegistry(workbench.registry);

    const reapply = () => {
        if (!attached) return;
        emitEvent('session_info', { cwd, product: 'workbench' }, { turnId: null });
        for (const entry of agentEntries.values()) {
            emitEvent('agent_spawned', {
                agent_id: entry.id,
                type: entry.label,
                task: entry.summary,
            }, { agentId: entry.id, parentAgentId: entry.parentId, turnId: null });
            emitEvent('agent_status', {
                agent_id: entry.id,
                status: entry.status === 'working' ? 'working' : (entry.health === 'offline' ? 'offline' : 'online'),
                type: entry.label,
                task: entry.summary,
            }, { agentId: entry.id, parentAgentId: entry.parentId, turnId: null });
        }
        sendTopologyPlan();
    };

    const attach = () => {
        attached = true;
        reapply();
        if (observeJournal && !tailer) {
            try {
                tailer = startTailer({ onEvent: handleJournalEvent });
            } catch {
                tailer = null;
            }
            void probeAllAgents();
        }
    };

    const detach = () => {
        activeController?.abort();
        attached = false;
        try { tailer?.stop?.(); } catch { /* ignore */ }
        tailer = null;
    };

    const refresh = async () => {
        let rows = [];
        try { rows = readRegistry(); } catch { rows = []; }
        populateAgentsFromRegistry(rows, { forceSpawn: false });
        await probeAllAgents();
        return formatAgentsReport(agentEntries, mode);
    };

    const runTurn = async (text, { session = null, jsonlWriter = null, sendSessionState = null, followupId = null } = {}) => {
        processing = true;
        const turnId = `workbench_turn_${++turnNumber}`;
        activeTurnId = turnId;
        const target = text.match(/^@(\S+)\s+[\s\S]+$/)?.[1];
        const { worker = null, repoName } = resolveWorkbenchTask(text, { repos, workersByHash, workersByName });
        activeWorkerId = worker?.id ?? null;
        const workerEntry = activeWorkerId ? agentEntries.get(activeWorkerId) : null;
        const workerLabel = workerEntry?.label || repoName || activeWorkerId || 'worker';
        const taskPreview = (target ? text.replace(/^@\S+\s+/, '') : text).slice(0, 72);

        if (jsonlWriter) {
            jsonlWriter.ensureSessionId();
            if (session && !session.id) session.id = jsonlWriter.sessionId;
            if (!followupId) jsonlWriter.writeUserTurn(text);
        }
        if (session) {
            session.turns = (session.turns || 0) + 1;
            session.lastTask = text;
            if (!followupId) session.history?.push({ role: 'user', content: text });
        }

        emitEvent('turn_started', { text }, { turnId });

        const orch = agentEntries.get('orchestrator');
        if (orch) {
            orch.status = 'working';
            emitEvent('agent_status', {
                agent_id: 'orchestrator',
                status: 'working',
                task: worker ? `Routing → ${workerLabel}` : 'Selecting registered workers',
                elapsed_ms: 0,
            }, { agentId: 'orchestrator', parentAgentId: 'main', turnId });
        }
        if (worker) {
            if (workerEntry) workerEntry.status = 'working';
            emitEvent('agent_status', {
                agent_id: worker.id,
                status: 'working',
                task: taskPreview || workerEntry?.summary || '',
                elapsed_ms: 0,
            }, { agentId: worker.id, parentAgentId: 'orchestrator', turnId });
        }
        emitEvent('plan', {
            items: [
                `[done] Dispatch (${modeLabel})`,
                worker ? `[in_progress] Orchestrator → ${workerLabel}` : '[in_progress] Orchestrator planning and delegation',
                '[pending] Collect worker evidence',
            ],
        }, { turnId });

        const controller = new AbortController();
        activeController = controller;
        const started = Date.now();
        let turnUsage = null;
        let acceptedTask = null;
        let resolveAccepted;
        const accepted = new Promise(resolve => { resolveAccepted = resolve; });
        const observations = [];
        let turnSucceeded = false;
        const followups = new TurnFollowups({
            persist: async (item, options) => {
                await jsonlWriter?.persistFollowup(item, options);
                if (options?.initial) session?.history?.push({ role: 'user', content: item.instruction, interventionId: item.id });
            },
            send: async (instruction, { idempotencyKey, timeoutMs }) => {
                const routed = resolveWorkbenchTask(instruction, { repos, workersByHash, workersByName });
                if (routed.error) throw new Error(routed.error);
                if (!workbench.sendIntervention || mode === 'managed') return { status: 'queued_next_turn' };
                if (!acceptedTask) {
                    let timer;
                    try {
                        await Promise.race([accepted, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
                    } finally { clearTimeout(timer); }
                }
                if (!acceptedTask || controller.signal.aborted) return { status: 'queued_next_turn' };
                return workbench.sendIntervention({ taskId: acceptedTask.taskId, instruction: routed.task,
                    interventionId: idempotencyKey, workerId: routed.worker?.id, timeoutMs });
            },
            onDelivered: item => emitEvent('followup_applied', { text: item.instruction }, { turnId }),
        });
        activeFollowups = followups;
        const finishFollowups = async () => {
            activeFollowups = null;
            resolveAccepted();
            await Promise.all(observations);
            const nextFollowups = await followups.finish({ continueAutomatically: turnSucceeded && !controller.signal.aborted });
            if (followupId) await jsonlWriter?.persistFollowup({ id: followupId, instruction: text,
                status: turnSucceeded && !controller.signal.aborted ? 'completed' : 'held' });
            if ([...followups.items.values()].some(item => item.status === 'held')) emitEvent('followup_held', {}, { turnId });
            return nextFollowups;
        };

        const recordUsage = (rawUsage) => {
            const parsed = normalizeWorkbenchUsage(rawUsage);
            if (!parsed) return;
            turnUsage = parsed;
            if (session) {
                session.inputTokens = (session.inputTokens || 0) + parsed.input;
                session.outputTokens = (session.outputTokens || 0) + parsed.output;
                if (parsed.cost !== undefined) session.totalCost = (session.totalCost || 0) + parsed.cost;
                if (parsed.model) session.model = parsed.model;
            }
            const perAgent = {};
            if (worker?.id) {
                const prev = perAgentUsage.get(worker.id) || { input: 0, output: 0, total: 0, cost: 0, hasCost: false };
                prev.input += parsed.input;
                prev.output += parsed.output;
                prev.total += parsed.total;
                if (parsed.cost !== undefined) {
                    prev.cost += parsed.cost;
                    prev.hasCost = true;
                }
                perAgentUsage.set(worker.id, prev);
                perAgent[worker.id] = {
                    input_tokens: prev.input,
                    output_tokens: prev.output,
                    total_tokens: prev.total,
                    ...(prev.hasCost ? { cost_usd: prev.cost } : {}),
                };
            }
            emitEvent('usage_update', {
                input_tokens: session?.inputTokens ?? parsed.input,
                output_tokens: session?.outputTokens ?? parsed.output,
                total_tokens: (session?.inputTokens ?? parsed.input) + (session?.outputTokens ?? parsed.output),
                ...(session?.totalCost !== undefined ? { cost_usd: session.totalCost } : (parsed.cost !== undefined ? { cost_usd: parsed.cost } : {})),
                ...(parsed.model ? { model: parsed.model } : {}),
                ...(Object.keys(perAgent).length ? { per_agent: perAgent } : {}),
            }, { agentId: 'main', turnId });
            sendSessionState?.();
        };

        try {
            if (followupId) await jsonlWriter?.persistFollowup({ id: followupId, instruction: text, status: 'started' });
            const result = await workbench.delegate(
                text,
                message => {
                    const clean = String(message || '').trim();
                    if (!clean) return;
                    emitEvent('thinking', { chunk: clean.slice(0, 240) }, { agentId: 'main', turnId });
                },
                controller.signal,
                {
                    onAccepted: task => { acceptedTask = task; resolveAccepted(); },
                    onToolEvent: ({ marker, detail, workerId }) => {
                        const payload = parseDetail(detail);
                        if (marker?.startsWith('user_intervention_')) {
                            const observation = followups.observe({ type: marker, data: payload });
                            observation.catch(() => {});
                            observations.push(observation);
                            return;
                        }
                        const toolName = String(payload.tool || 'tool');
                        const targetId = payload.worker_id || workerId || worker?.id || 'orchestrator';
                        const callId = typeof payload.call_id === 'string' && payload.call_id
                            ? payload.call_id
                            : `${turnId}:${targetId}:${toolName}`;
                        if (marker === 'tool_call') {
                            emitToolLifecycle({ phase: 'start', callId, toolName, workerId: targetId, args: payload.args || null });
                            emitEvent('plan', {
                                items: [
                                    `[done] Dispatch (${modeLabel})`,
                                    `[done] Orchestrator → ${workerLabel}`,
                                    `[in_progress] ${workerLabel} · ${toolName}`,
                                ],
                            }, { turnId });
                        } else if (marker === 'tool_done') {
                            emitToolLifecycle({
                                phase: 'finish',
                                callId,
                                toolName,
                                workerId: targetId,
                                ok: payload.success !== false,
                                durationMs: Number(payload.duration_ms) || 0,
                            });
                        }
                    },
                    onUsage: recordUsage,
                },
            );
            const ok = !controller.signal.aborted && result !== false && result?.ok !== false;
            turnSucceeded = ok;
            const answer = typeof result === 'object' && result !== null
                ? String(result.answer ?? '')
                : (ok ? 'Task completed.' : 'Task was not dispatched.');
            if (result && typeof result === 'object' && result.usage && !turnUsage) {
                recordUsage(result.usage);
            }
            const durationMs = Date.now() - started;

            if (session && answer) {
                session.history?.push({ role: 'assistant', content: answer });
            }
            if (jsonlWriter && answer) {
                jsonlWriter.accumulateContent(answer);
                if (turnUsage) jsonlWriter.setTurnUsage({
                    input_tokens: turnUsage.input,
                    output_tokens: turnUsage.output,
                }, session?.model || turnUsage.model);
                jsonlWriter.flushAssistantTurn();
            }

            emitEvent('content', {
                text: answer,
                final_text_hash: createHash('sha256').update(answer).digest('hex'),
            }, { turnId });
            if (worker) {
                if (workerEntry) workerEntry.status = ok ? 'online' : 'failed';
                emitEvent('agent_finished', {
                    agent_id: worker.id,
                    ok,
                    report: answer,
                    duration_ms: durationMs,
                }, { agentId: worker.id, parentAgentId: 'orchestrator', turnId });
            }
            if (orch) {
                orch.status = 'online';
                emitEvent('agent_status', {
                    agent_id: 'orchestrator',
                    status: 'online',
                    task: orch.summary,
                }, { agentId: 'orchestrator', parentAgentId: 'main', turnId });
            }
            emitEvent('turn_ended', {
                ok,
                summary: ok ? 'Workbench task completed.' : 'Workbench task failed.',
                duration_ms: durationMs,
                ...(turnUsage?.cost !== undefined ? { turn_cost_usd: turnUsage.cost } : {}),
            }, { turnId });
            return { ok, answer, nextFollowups: await finishFollowups() };
        } catch (error) {
            const durationMs = Date.now() - started;
            const answer = `Workbench error: ${error.message}`;
            emitEvent('content', {
                text: answer,
                final_text_hash: createHash('sha256').update(answer).digest('hex'),
            }, { turnId });
            if (worker) {
                if (workerEntry) workerEntry.status = 'failed';
                emitEvent('agent_finished', {
                    agent_id: worker.id,
                    ok: false,
                    error: error.message,
                    duration_ms: durationMs,
                }, { agentId: worker.id, parentAgentId: 'orchestrator', turnId });
            }
            if (orch) {
                orch.status = 'online';
                emitEvent('agent_status', {
                    agent_id: 'orchestrator',
                    status: 'online',
                    task: orch.summary,
                }, { agentId: 'orchestrator', parentAgentId: 'main', turnId });
            }
            emitEvent('turn_ended', {
                ok: false,
                summary: error.message,
                duration_ms: durationMs,
            }, { turnId });
            turnSucceeded = false;
            return { ok: false, answer, nextFollowups: await finishFollowups() };
        } finally {
            activeFollowups = null;
            resolveAccepted();
            processing = false;
            activeController = null;
            activeTurnId = null;
            activeWorkerId = null;
            activeToolCalls.clear();
            sendSessionState?.();
            sendTopologyPlan();
        }
    };

    const cancelActiveTurn = () => {
        activeController?.abort();
    };

    return {
        get isRunning() { return processing; },
        submitFollowup: async instruction => {
            if (!activeFollowups) return false;
            try { await activeFollowups.submit(instruction); }
            catch (error) { emitEvent('followup_save_failed', { error: error.message, next_step: instruction }); }
            return true;
        },
        mode,
        modeLabel,
        agentEntries,
        attach,
        reapply,
        detach,
        refresh,
        probeAllAgents,
        handleJournalEvent,
        runTurn,
        cancelActiveTurn,
        formatAgentsReport: () => formatAgentsReport(agentEntries, mode),
        formatRecentLogs: (filter = '') => {
            let events = [];
            try { events = readLogs(); } catch { events = []; }
            return formatRecentLogs(events, filter);
        },
    };
}
