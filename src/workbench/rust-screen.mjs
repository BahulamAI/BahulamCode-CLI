import { createHash, randomUUID } from 'node:crypto';
import { rustTuiAvailable, startRustTuiHost } from '../daemon/rust-tui-host.mjs';
import { rustTuiEnvironment } from '../daemon/rust-tui-settings.mjs';
import { readRecentRunEvents } from '../factory/run-journal.mjs';
import { readWorkbenchRegistry } from '../tools/remote-trigger.mjs';
import { formatAgentsReport, formatRecentLogs } from './tui-controller.mjs';
import {
    createWorkbenchJournalTailer,
    describeWorkbenchAgent,
    probeWorkbenchAgentCard,
} from './observer.mjs';

const STANDALONE_COMMANDS = Object.freeze([
    { name: '/agents', description: 'Show A2A topology, routes, health, skills, and compiled specs' },
    { name: '/status', description: 'Probe Agent Cards and show Workbench mode and live health' },
    { name: '/logs', description: 'Show recent A2A observability journal events' },
    { name: '/refresh', description: 'Reload registry rows and re-probe Agent Cards' },
    { name: '/help', description: 'Show Workbench shortcuts and @repo routing help' },
    { name: '/quit', description: 'Exit Workbench session' },
]);

function shortId(value) {
    const str = String(value || '');
    return str.length > 12 ? str.slice(0, 12) : str;
}

function parseDetail(detail) {
    if (!detail) return {};
    if (typeof detail === 'object') return detail;
    try { return JSON.parse(detail) || {}; } catch { return {}; }
}

function normalizeUsageNumbers(usage) {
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

function buildTopologyPlanItems(entries) {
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

/** Run the Workbench prompt and live A2A agent visualization through the shared Rust TUI. */
export function createRustWorkbenchScreen({
    onMessage,
    repos = [],
    workersByHash = new Map(),
    workersByName = new Map(),
    registry = null,
    mode = 'local',
    orchestrator = null,
    cwd = process.cwd(),
    stdin = process.stdin,
    stdout = process.stdout,
    env = process.env,
    available = rustTuiAvailable,
    hostFactory = startRustTuiHost,
    readRegistry = readWorkbenchRegistry,
    readLogs = readRecentRunEvents,
    probeCard = probeWorkbenchAgentCard,
    startTailer = createWorkbenchJournalTailer,
    observeJournal = hostFactory === startRustTuiHost,
} = {}) {
    if (!stdin.isTTY || !stdout.isTTY) return null;
    if (!available()) {
        throw new Error('BAHULAM_TUI=rust was requested, but the Rust TUI binary is unavailable. Run npm run tui:build.');
    }

    const sessionId = `workbench_${randomUUID()}`;
    const modeLabel = mode === 'managed' ? 'Managed' : 'Local';
    let sequence = 0;
    let turnNumber = 0;
    let activeTurnId = null;
    let activeWorkerId = null;
    let closed = false;
    let activeController = null;
    let processing = false;
    const queue = [];
    const agentEntries = new Map();
    const spawnedIds = new Set();
    const activeToolCalls = new Map();
    const cumulativeUsage = { input: 0, output: 0, cost: 0, hasCost: false, model: '' };
    const perAgentUsage = new Map();
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });

    const resolvedEnv = hostFactory === startRustTuiHost
        ? { ...rustTuiEnvironment({ cwd, env }), BAHULAM_TUI: 'rust' }
        : { ...env, BAHULAM_TUI: 'rust' };

    const host = hostFactory({
        env: resolvedEnv,
        mode: 'workbench',
        onCommand: command => {
            const data = command?.data || {};
            if (command?.type === 'prompt') {
                const text = String(data.text || '').trim();
                if (text) enqueueOrHandle(text);
            } else if (command?.type === 'run_slash') {
                const name = String(data.name || '').trim();
                const args = Array.isArray(data.args) ? data.args.map(v => String(v).trim()).filter(Boolean) : [];
                const line = [name, ...args].filter(Boolean).join(' ');
                if (line) enqueueOrHandle(line);
            } else if (command?.type === 'interrupt') {
                activeController?.abort();
            } else if (command?.type === 'bye') {
                close();
            }
        },
        onExit: result => {
            stopObservers();
            closed = true;
            resolveDone(result);
        },
    });

    const send = (type, data, { agentId = 'main', parentAgentId = null, turnId = null } = {}) => {
        if (closed) return;
        void host.send({
            v: 2,
            seq: ++sequence,
            ts: new Date().toISOString(),
            type,
            session_id: sessionId,
            ...(turnId ? { turn_id: turnId } : {}),
            ...(agentId ? { agent_id: agentId } : {}),
            ...(parentAgentId ? { parent_agent_id: parentAgentId } : {}),
            data,
        });
    };

    const sendSessionState = (status = 'ready') => {
        send('session_state', {
            cwd,
            model: cumulativeUsage.model,
            model_mode: modeLabel,
            model_route: '',
            permission_mode: mode,
            status,
        });
    };

    const sendTopologyPlan = () => {
        if (processing) return;
        send('plan_updated', { items: buildTopologyPlanItems(agentEntries) });
    };

    const syncAgentEntry = (row, { repo = null, card = null } = {}) => {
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

        if (!spawnedIds.has(merged.id)) {
            spawnedIds.add(merged.id);
            send('agent_spawned', {
                agent_id: merged.id,
                type: merged.label,
                task: merged.summary,
            }, { agentId: merged.id, parentAgentId: merged.parentId });
            send('agent_status', {
                agent_id: merged.id,
                status: merged.status === 'working' ? 'working' : (merged.health === 'offline' ? 'offline' : 'online'),
                type: merged.label,
                task: merged.summary,
            }, { agentId: merged.id, parentAgentId: merged.parentId });
        } else {
            send('agent_status', {
                agent_id: merged.id,
                status: merged.status === 'working' ? 'working' : (merged.health === 'offline' ? 'offline' : 'online'),
                type: merged.label,
                task: merged.summary,
            }, { agentId: merged.id, parentAgentId: merged.parentId });
        }
        return merged;
    };

    const populateAgentsFromRegistry = (rows) => {
        const repoByHash = new Map(repos.map(repo => [repo.hash, repo]));
        const list = Array.isArray(rows) ? rows : [];
        const orchRow = list.find(row => row.id === 'orchestrator')
            || (orchestrator ? { id: orchestrator.id || 'orchestrator', agent_card_url: orchestrator.agent_card_url, routes: orchestrator.routes, workbench_mode: mode } : null)
            || { id: 'orchestrator', workbench_mode: mode };
        syncAgentEntry(orchRow);

        const seenWorkers = new Set();
        for (const repo of repos) {
            const worker = workersByHash.get(repo.hash) ?? workersByName.get(repo.name);
            if (!worker) continue;
            seenWorkers.add(worker.id);
            const fullRow = list.find(row => row.id === worker.id) || { ...worker, project_root: worker.project_root || repo.root };
            syncAgentEntry(fullRow, { repo });
        }
        for (const row of list) {
            if (!row?.id || row.id === 'orchestrator' || seenWorkers.has(row.id)) continue;
            if (row.kind !== 'repository' && !row.compiled_worker) continue;
            seenWorkers.add(row.id);
            syncAgentEntry(row, { repo: row.project_hash ? repoByHash.get(row.project_hash) : null });
        }
        sendTopologyPlan();
    };

    const probeAllAgents = async () => {
        if (closed) return;
        const targets = [...agentEntries.values()].filter(entry => entry.route);
        if (!targets.length) return;
        await Promise.all(targets.map(async entry => {
            const card = await probeCard(entry.route);
            if (closed) return;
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
                send('agent_status', {
                    agent_id: current.id,
                    status: current.status,
                    type: current.label,
                    task: current.summary,
                }, { agentId: current.id, parentAgentId: current.parentId });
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
            send('tool_requested', {
                tool_id: resolvedCallId,
                name: toolName,
                ...(args ? { args } : {}),
            }, { agentId: targetId, parentAgentId: parentId, turnId: activeTurnId });
            send('tool_started', {
                tool_id: resolvedCallId,
            }, { agentId: targetId, parentAgentId: parentId, turnId: activeTurnId });
            return;
        }
        const existing = activeToolCalls.get(resolvedCallId);
        if (!existing) {
            // Emit start before finish if the finish arrived first from journal/stream.
            send('tool_requested', { tool_id: resolvedCallId, name: toolName }, { agentId: targetId, parentAgentId: parentId, turnId: activeTurnId });
            send('tool_started', { tool_id: resolvedCallId }, { agentId: targetId, parentAgentId: parentId, turnId: activeTurnId });
        }
        activeToolCalls.delete(resolvedCallId);
        send('tool_finished', {
            tool_id: resolvedCallId,
            ok,
            duration_ms: durationMs || (existing ? Date.now() - existing.startedAt : 0),
            summary: summary || `${toolName} ${ok ? 'completed' : 'failed'}`,
        }, { agentId: targetId, parentAgentId: parentId, turnId: activeTurnId });
    };

    const recordUsage = (rawUsage, workerId) => {
        const parsed = normalizeUsageNumbers(rawUsage);
        if (!parsed) return;
        cumulativeUsage.input += parsed.input;
        cumulativeUsage.output += parsed.output;
        if (parsed.cost !== undefined) {
            cumulativeUsage.cost += parsed.cost;
            cumulativeUsage.hasCost = true;
        }
        if (parsed.model) {
            cumulativeUsage.model = parsed.model;
            sendSessionState(processing ? 'working' : 'ready');
        }
        const targetId = workerId || activeWorkerId;
        const perAgent = {};
        if (targetId) {
            const prev = perAgentUsage.get(targetId) || { input: 0, output: 0, total: 0, cost: 0, hasCost: false };
            prev.input += parsed.input;
            prev.output += parsed.output;
            prev.total += parsed.total;
            if (parsed.cost !== undefined) {
                prev.cost += parsed.cost;
                prev.hasCost = true;
            }
            perAgentUsage.set(targetId, prev);
            perAgent[targetId] = {
                input_tokens: prev.input,
                output_tokens: prev.output,
                total_tokens: prev.total,
                ...(prev.hasCost ? { cost_usd: prev.cost } : {}),
            };
        }
        send('usage_update', {
            input_tokens: cumulativeUsage.input,
            output_tokens: cumulativeUsage.output,
            total_tokens: cumulativeUsage.input + cumulativeUsage.output,
            ...(cumulativeUsage.hasCost ? { cost_usd: cumulativeUsage.cost } : {}),
            ...(cumulativeUsage.model ? { model: cumulativeUsage.model } : {}),
            ...(Object.keys(perAgent).length ? { per_agent: perAgent } : {}),
        }, { agentId: 'main', turnId: activeTurnId });
    };

    const handleJournalEvent = (event) => {
        if (closed || !event || typeof event !== 'object') return;
        const kind = event.kind;
        const agentId = event.agentId;
        if (kind === 'agent.online' && agentId) {
            const entry = agentEntries.get(agentId);
            if (entry && entry.status !== 'working') {
                entry.health = 'online';
                entry.status = 'online';
                send('agent_status', { agent_id: agentId, status: 'online', task: entry.summary }, { agentId, parentAgentId: entry.parentId });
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
                send('agent_status', {
                    agent_id: 'orchestrator',
                    status: 'working',
                    task: `Handoff → ${targetLabel}`,
                }, { agentId: 'orchestrator', parentAgentId: 'main', turnId: activeTurnId });
            }
            if (targetEntry) {
                targetEntry.status = 'working';
                send('agent_status', {
                    agent_id: targetEntry.id,
                    status: 'working',
                    task: `A2A task ${shortId(event.taskId || event.childTaskId || '')}`.trim(),
                }, { agentId: targetEntry.id, parentAgentId: targetEntry.parentId, turnId: activeTurnId });
            }
            send('plan_updated', {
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
                send('agent_status', {
                    agent_id: targetEntry.id,
                    status: targetEntry.status,
                    task: targetEntry.summary,
                }, { agentId: targetEntry.id, parentAgentId: targetEntry.parentId, turnId: activeTurnId });
            }
            send('plan_updated', {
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
            const label = String(event.subagent || 'Specialist');
            spawnedIds.add(subId);
            send('agent_spawned', {
                agent_id: subId,
                type: label,
                task: `Specialist via ${agentEntries.get(parentId)?.label || parentId}`,
            }, { agentId: subId, parentAgentId: parentId, turnId: activeTurnId });
            return;
        }
        if ((kind === 'subagent.completed' || kind === 'subagent.failed' || kind === 'subagent.canceled') && event.subagentRunId) {
            const parentId = agentId || activeWorkerId || 'orchestrator';
            const subId = String(event.subagentRunId);
            const ok = kind === 'subagent.completed';
            send('agent_finished', {
                agent_id: subId,
                ok,
                report: event.summary || (ok ? 'Specialist completed.' : `Specialist ${kind.split('.')[1]}.`),
                ...(ok ? {} : { error: event.reason || kind }),
            }, { agentId: subId, parentAgentId: parentId, turnId: activeTurnId });
        }
    };

    const handleSlashCommand = async (line) => {
        const [cmd, ...rest] = line.trim().split(/\s+/);
        const arg = rest.join(' ');
        if (cmd === '/quit' || cmd === '/exit') {
            close();
            return;
        }
        if (cmd === '/help') {
            send('command_result', {
                name: '/help',
                ok: true,
                result: [
                    'Workbench shortcuts & commands:',
                    '  @repo <task>    Route a task to a specific registered repository worker',
                    '  Alt+A           Toggle / focus the A2A Agents hierarchy sidebar',
                    '  Tab             Cycle focus between prompt, transcript, and A2A Agents',
                    '  ↑↓ + Enter      Inspect an individual agent\'s live tool calls & transcript',
                    '  Esc             Return to main conversation or interrupt an active turn',
                    '',
                    ...STANDALONE_COMMANDS.map(item => `  ${item.name.padEnd(14)} ${item.description}`),
                ].join('\n'),
            });
            return;
        }
        if (cmd === '/agents') {
            send('command_result', { name: '/agents', ok: true, result: formatAgentsReport(agentEntries, mode) });
            return;
        }
        if (cmd === '/status') {
            await probeAllAgents();
            const online = [...agentEntries.values()].filter(entry => entry.health === 'online').length;
            send('command_result', {
                name: '/status',
                ok: true,
                result: [
                    `Mode: ${modeLabel}  ·  ${online}/${agentEntries.size} A2A agents online`,
                    `Workspace: ${cwd}`,
                    '',
                    formatAgentsReport(agentEntries, mode),
                ].join('\n'),
            });
            return;
        }
        if (cmd === '/refresh') {
            let rows = [];
            try { rows = readRegistry(); } catch { rows = []; }
            populateAgentsFromRegistry(rows);
            await probeAllAgents();
            send('command_result', {
                name: '/refresh',
                ok: true,
                result: `Reloaded ${agentEntries.size} A2A agent(s).\n\n${formatAgentsReport(agentEntries, mode)}`,
            });
            return;
        }
        if (cmd === '/logs') {
            let events = [];
            try { events = readLogs(); } catch { events = []; }
            send('command_result', { name: '/logs', ok: true, result: formatRecentLogs(events, arg) });
            return;
        }
        send('command_result', {
            name: cmd,
            ok: false,
            result: `Unknown command "${cmd}". Type /help to list available commands.`,
        });
    };

    const enqueueOrHandle = (text) => {
        if (text.startsWith('/')) {
            void handleSlashCommand(text);
            return;
        }
        queue.push(text);
        void drain();
    };

    // Startup events matching the regular CLI protocol & styling.
    send('session_started', { cwd, product: 'workbench' });
    sendSessionState('ready');
    send('command_catalog', { commands: STANDALONE_COMMANDS });
    populateAgentsFromRegistry(registry);

    let tailer = null;
    if (observeJournal) {
        try {
            tailer = startTailer({ onEvent: handleJournalEvent });
        } catch {
            tailer = null;
        }
        void probeAllAgents();
    }

    function stopObservers() {
        try { tailer?.stop?.(); } catch { /* ignore */ }
        tailer = null;
    }

    async function drain() {
        if (processing || closed) return;
        processing = true;
        try {
            while (queue.length && !closed) {
                const text = queue.shift();
                const turnId = `workbench_turn_${++turnNumber}`;
                activeTurnId = turnId;
                const target = text.match(/^@(\S+)\s+[\s\S]+$/)?.[1];
                const repo = target
                    ? repos.find(item => item.name === target || item.hash === target)
                    : repos[0];
                const worker = repo ? (workersByHash.get(repo.hash) ?? workersByName.get(repo.name)) : null;
                activeWorkerId = worker?.id ?? null;
                const workerEntry = activeWorkerId ? agentEntries.get(activeWorkerId) : null;
                const workerLabel = workerEntry?.label || repo?.name || activeWorkerId || 'worker';
                const taskPreview = (target ? text.replace(/^@\S+\s+/, '') : text).slice(0, 72);

                send('turn_started', { text }, { turnId });
                sendSessionState('working');

                const orch = agentEntries.get('orchestrator');
                if (orch) {
                    orch.status = 'working';
                    send('agent_status', {
                        agent_id: 'orchestrator',
                        status: 'working',
                        task: `Routing → ${workerLabel}`,
                        elapsed_ms: 0,
                    }, { agentId: 'orchestrator', parentAgentId: 'main', turnId });
                }
                if (worker) {
                    if (workerEntry) workerEntry.status = 'working';
                    send('agent_status', {
                        agent_id: worker.id,
                        status: 'working',
                        task: taskPreview || workerEntry?.summary || '',
                        elapsed_ms: 0,
                    }, { agentId: worker.id, parentAgentId: 'orchestrator', turnId });
                }
                send('plan_updated', {
                    items: [
                        `[done] Dispatch (${modeLabel})`,
                        `[in_progress] Orchestrator → ${workerLabel}`,
                        '[pending] Collect worker evidence',
                    ],
                });

                const controller = new AbortController();
                activeController = controller;
                const started = Date.now();
                let turnUsage = null;
                try {
                    const result = await onMessage(
                        text,
                        message => {
                            const clean = String(message || '').trim();
                            if (!clean) return;
                            send('thinking_delta', { chunk: clean.slice(0, 240) }, { agentId: 'main', turnId });
                        },
                        controller.signal,
                        {
                            onToolEvent: ({ marker, detail, workerId }) => {
                                const payload = parseDetail(detail);
                                const toolName = String(payload.tool || 'tool');
                                const targetId = workerId || worker?.id || 'orchestrator';
                                const callId = typeof payload.call_id === 'string' && payload.call_id
                                    ? payload.call_id
                                    : `${turnId}:${targetId}:${toolName}`;
                                if (marker === 'tool_call') {
                                    emitToolLifecycle({
                                        phase: 'start',
                                        callId,
                                        toolName,
                                        workerId: targetId,
                                        args: payload.args || null,
                                    });
                                    send('plan_updated', {
                                        items: [
                                            `[done] Dispatch (${modeLabel})`,
                                            `[done] Orchestrator → ${workerLabel}`,
                                            `[in_progress] ${workerLabel} · ${toolName}`,
                                        ],
                                    });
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
                            onUsage: usage => {
                                turnUsage = usage;
                                recordUsage(usage, worker?.id);
                            },
                        },
                    );
                    const ok = result !== false && result?.ok !== false;
                    const answer = typeof result === 'object' && result !== null
                        ? String(result.answer ?? '')
                        : (ok ? 'Task completed.' : 'Task was not dispatched.');
                    if (result && typeof result === 'object' && result.usage && !turnUsage) {
                        turnUsage = result.usage;
                        recordUsage(result.usage, worker?.id);
                    }
                    const durationMs = Date.now() - started;
                    send('message_end', {
                        text: answer,
                        final_text_hash: createHash('sha256').update(answer).digest('hex'),
                    }, { turnId });
                    if (worker) {
                        if (workerEntry) workerEntry.status = ok ? 'online' : 'failed';
                        send('agent_finished', {
                            agent_id: worker.id,
                            ok,
                            report: answer,
                            duration_ms: durationMs,
                        }, { agentId: worker.id, parentAgentId: 'orchestrator', turnId });
                    }
                    if (orch) {
                        orch.status = 'online';
                        send('agent_status', {
                            agent_id: 'orchestrator',
                            status: 'online',
                            task: orch.summary,
                        }, { agentId: 'orchestrator', parentAgentId: 'main', turnId });
                    }
                    const parsedTurnUsage = normalizeUsageNumbers(turnUsage);
                    send('turn_ended', {
                        ok,
                        summary: ok ? 'Workbench task completed.' : 'Workbench task failed.',
                        duration_ms: durationMs,
                        ...(parsedTurnUsage?.cost !== undefined ? { turn_cost_usd: parsedTurnUsage.cost } : {}),
                    }, { turnId });
                } catch (error) {
                    const durationMs = Date.now() - started;
                    const answer = `Workbench error: ${error.message}`;
                    send('message_end', {
                        text: answer,
                        final_text_hash: createHash('sha256').update(answer).digest('hex'),
                    }, { turnId });
                    if (worker) {
                        if (workerEntry) workerEntry.status = 'failed';
                        send('agent_finished', {
                            agent_id: worker.id,
                            ok: false,
                            error: error.message,
                            duration_ms: durationMs,
                        }, { agentId: worker.id, parentAgentId: 'orchestrator', turnId });
                    }
                    if (orch) {
                        orch.status = 'online';
                        send('agent_status', {
                            agent_id: 'orchestrator',
                            status: 'online',
                            task: orch.summary,
                        }, { agentId: 'orchestrator', parentAgentId: 'main', turnId });
                    }
                    send('turn_ended', {
                        ok: false,
                        summary: error.message,
                        duration_ms: durationMs,
                    }, { turnId });
                } finally {
                    activeController = null;
                    activeTurnId = null;
                    activeWorkerId = null;
                    activeToolCalls.clear();
                }
            }
        } finally {
            processing = false;
            sendSessionState('ready');
            sendTopologyPlan();
        }
    }

    function close() {
        stopObservers();
        if (closed) return;
        activeController?.abort();
        host.close();
    }

    return {
        done,
        close,
        dispose: close,
        // Exposed for deterministic testing of journal ingestion.
        handleJournalEvent,
    };
}
