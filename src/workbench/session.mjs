/**
 * Workbench session — Phase 4 of the unified workbench TUI.
 *
 * `bahulamCli-dev workbench` (bare, no subcommand):
 *   1. discover repos (current dir, or one level deep)
 *   2. auto-register + spawn agents (they STAY alive)
 *   3. render the live Ink discovery checklist (falls back to logfmt)
 *   4. feed registry rows + each message's A2A turn into the TUI store
 *   5. render each message's result into the Ink views (V2 topology, V3 run,
 *      V7 result) with key-based navigation, then keep accepting input until
 *      `/quit`.
 */

import readline from 'node:readline';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventBus } from '../events/index.mjs';
import { createInteractiveApp, attachBus, renderView, formatUsageMeter } from '../tui/index.mjs';
import { createStore, apply } from '../tui/lib/store.mjs';
import { KIND } from '../tui/lib/events.mjs';
import { RemoteTriggerTool, readWorkbenchRegistry } from '../tools/remote-trigger.mjs';
import { readWorkstationConfig } from '../factory/workstation-config.mjs';
import { orchestratorAgentPort } from '../factory/workbench-routes.mjs';
import { runDiscovery, teardownWorkbenchAgents } from './discover.mjs';
import { createWorkbenchScreen, canUseWorkbenchScreen } from './screen.mjs';
import { isWorkbenchReviewPrompt, runWorkbenchReviewPrompt } from './prompt-review.mjs';
import { VIEW_HELP_LINES } from '../tui/lib/view-labels.mjs';

const VIEW_ORDER = ['0', '1', '2', '3', '4', '5', '6', '7', '8'];

const nowIso = () => new Date().toISOString();

/**
 * Robust line reader: works for both TTY and piped stdin (a plain
 * `rl.question()` loop drops lines that arrive while awaiting a delegate).
 */
function makeLineReader(rl) {
    const queue = [];
    const waiters = [];
    rl.on('line', (line) => {
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else queue.push(line);
    });
    rl.on('close', () => {
        for (const waiter of waiters) waiter(null);
        waiters.length = 0;
    });
    return function nextLine() {
        return new Promise((resolve) => {
            if (queue.length) return resolve(queue.shift());
            waiters.push(resolve);
        });
    };
}

/**
 * Feed registry rows into the store as B_registry_row (REG) events so the
 * V2 Topology view has agents to render. Workers collide on `agent_slug`
 * ("worker"), so we key them by repo name/hash for a unique per-repo row.
 */
export function feedRegEvents(store, registry, repos) {
    const byHash = new Map();
    for (const repo of repos) byHash.set(repo.hash, repo);
    const seen = new Set();
    for (const row of registry) {
        const isRepo = row.kind === 'repository';
        const repo = isRepo ? byHash.get(row.project_hash) : null;
        if (isRepo && !repo) continue;
        if (!isRepo && row.id !== 'orchestrator') continue;
        const name = repo?.name ?? (row.project_root ? basename(row.project_root) : null) ?? row.project_hash ?? row.id;
        const slug = isRepo ? name : 'orchestrator';
        if (seen.has(slug)) continue;
        seen.add(slug);
        apply(store, {
            kind: KIND.REG,
            id: row.id,
            agent_slug: slug,
            agent_card_url: row.agent_card_url ?? null,
            registry_kind: row.kind ?? 'host-process',
            root_kind: row.root_kind ?? (isRepo ? 'repository' : 'standalone'),
            access: row.access ?? 'read-write',
            project_root: row.project_root ?? null,
            project_hash: row.project_hash ?? null,
            sandbox_id: row.sandbox_id ?? null,
            health_last_verified: nowIso(),
            transport: row.transport ?? 'A2A JSON-RPC',
        });
    }
}

/**
 * Strip the delegate wrapper(s) down to the actual answer text. The delegate
 * hops client → orchestrator → worker, so the answer can be nested inside
 * multiple `A2A task <id> (label):\n…` envelopes. Unwrap every leading one.
 */
export function extractAnswer(result) {
    let s = String(result).trim();
    for (let i = 0; i < 6; i += 1) {
        if (!s.startsWith('A2A task ')) break;
        const nl = s.indexOf('\n');
        if (nl === -1) break;
        const rest = s.slice(nl + 1).trim();
        if (!rest) break;
        s = rest;
    }
    return s;
}

/**
 * Synthesize a completed NL turn into the store: USER + A2A request/response
 * + I_run, so V3 (run flow) and V7 (result) render the message's orchestration.
 *
 * AC-13: `runId` is REQUIRED and has no default. It used to default to
 * `randomUUID()`, which silently minted a run identifier on any call site that forgot
 * to pass one — the shape of default that let client-side minting hide. Callers in
 * managed mode must pass the Control-Plane-issued run; offline callers must pass their
 * own local id explicitly, so the choice is visible at every call site.
 */
export function applyTurn(store, { task, answer, repoName, terminalReason = 'success', usage = null, toolCalls = 0, runId }) {
    if (typeof runId !== 'string' || !runId) {
        throw new Error('applyTurn requires an explicit runId: pass the Control Plane issued run in managed mode, or a local id offline. It is never minted implicitly.');
    }
    const messageId = randomUUID();
    const ts = nowIso();
    apply(store, { kind: KIND.USER, text: task, source: 'session', ts });
    apply(store, { kind: KIND.A2A, message_id: messageId, from_agent: 'orchestrator', to_agent: 'orchestrator', type: 'delegate', ts });
    apply(store, { kind: KIND.A2A, response_to_message_id: messageId, status: terminalReason === 'fail' ? 'failed' : 'completed', summary: answer, ts });
    apply(store, {
        kind: KIND.RUN,
        run_id: runId,
        terminal_reason: terminalReason,
        exit_code: terminalReason === 'fail' ? 1 : 0,
        task_summary: repoName ? `${repoName}: ${task}` : task,
        session_answer: answer,
        ...(usage ? { usage } : {}),
        tool_calls: toolCalls,
        worker_slug: repoName,
        ts,
    });
    return messageId;
}

/**
 * M3: feed a streamed tool-lifecycle marker into the store so V4/V6 render
 * call rows live. Deliberately does NOT bump the per-agent CALLS stat (that
 * total is set once by applyTurn from the final A2A tool_calls metadata) so we
 * don't double-count live CALL_START events.
 */
export function feedLiveToolEvent(store, marker, detail, repoName) {
    let data = {};
    try { data = (typeof detail === 'string' ? JSON.parse(detail) : detail) || {}; } catch { data = {}; }
    const callId = typeof data.call_id === 'string' && data.call_id ? data.call_id : randomUUID();
    const toolName = String(data.tool || 'tool');
    if (marker === 'tool_call') {
        apply(store, { kind: KIND.CALL_START, call_id: callId, command: toolName, timeout_ms: 180000, ts: nowIso() });
        return { text: `${toolName} — running…` };
    }
    if (marker === 'tool_done') {
        const success = data.success !== false;
        apply(store, {
            kind: KIND.RESULT, call_id: callId, status: success ? 'pass' : 'fail',
            exit_code: success ? 0 : 1, duration_ms: Number(data.duration_ms) || 0,
            command: toolName, started_at: nowIso(), sandbox_id: 'session', stdout_tail_16k: '', ts: nowIso(),
        });
        return { text: `${toolName} — ${success ? 'done' : 'failed'}` };
    }
    if (marker === 'content') {
        return { text: String(data.text || data.message || 'thinking…').slice(0, 80) };
    }
    return null;
}

export function shiftView(current, delta) {
    const base = current ?? '3';
    const idx = VIEW_ORDER.indexOf(base);
    const next = (idx + delta + VIEW_ORDER.length) % VIEW_ORDER.length;
    return VIEW_ORDER[next];
}

/** Render one view frame (the 8 Ink views as text) to stdout. */
function renderSessionFrame(store, requestedView, { cols, rows }) {
    const viewId = requestedView ?? (store.run ? '7' : '3');
    const lines = renderView(viewId, store, { cols, rows, ansi: false });
    for (const line of lines) process.stdout.write(`${line}\n`);
    const meter = formatUsageMeter(store.run?.usage);
    if (meter) process.stdout.write(`\n  ${meter}\n`);
    process.stdout.write('\n');
    return viewId;
}

/**
 * @returns {Promise<number>} process exit code (0 ok, 1 failed)
 */
export async function runWorkbenchSession() {
    const cwd = process.cwd();
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

    // ── 1. Discovery — streaming Ink checklist when interactive ──────────────
    const bus = new EventBus();
    const store = createStore();
    store.discovery.active = true;

    let app = null;
    let unsub = null;
    const rustRequested = process.env.BAHULAM_TUI === 'rust';
    if (interactive && !rustRequested && canUseWorkbenchScreen()) {
        app = await createInteractiveApp({ store, stdout: process.stdout, stderr: process.stderr, stdin: process.stdin });
        if (app.mode === 'ink') {
            unsub = attachBus(bus, (event) => { try { app.feed(event); } catch { /* ignore */ } });
        } else {
            app.close?.();
            app = null;
        }
    }

    const { repos, agents, allHealthy } = await runDiscovery(cwd, { bus: app ? bus : null, quiet: Boolean(app) });

    if (!agentOk(agents, allHealthy)) {
        if (unsub && typeof unsub.unsubscribe === 'function') unsub.unsubscribe();
        if (app) app.close?.();
        process.stderr.write('[workbench] ✗ session could not start (discovery/agent startup failed).\n');
        if (agents) await teardownWorkbenchAgents(agents);
        return 1;
    }

    // ── 2. Release the Ink screen so a plain line editor owns stdin ──────────
    if (app) {
        await new Promise((resolve) => setTimeout(resolve, 450));
        if (unsub && typeof unsub.unsubscribe === 'function') unsub.unsubscribe();
        app.close();
        app = null;
    }

    // ── 3. Resolve orchestrator + worker→repo mapping from the registry ──────
    const registry = readWorkbenchRegistry();
    const mode = readWorkstationConfig().control_plane?.enabled === true ? 'managed' : 'local';
    const orchestrator = registry.find((r) => r.id === 'orchestrator' && r.agent_card_url)
        ?? { agent_card_url: `http://127.0.0.1:${orchestratorAgentPort(mode)}/.well-known/agent-card.json` };

    const workersByHash = new Map();
    const workersByName = new Map();
    for (const row of registry) {
        if (row.kind !== 'repository') continue;
        if (row.project_hash) workersByHash.set(row.project_hash, row);
    }
    for (const repo of repos) {
        const worker = workersByHash.get(repo.hash);
        if (worker) workersByName.set(repo.name, worker);
    }

    const primaryWorker = repos[0] ? workersByHash.get(repos[0].hash) : null;
    if (!primaryWorker) {
        process.stderr.write('[workbench] ✗ no worker registered for the discovered repo(s).\n');
        await teardownWorkbenchAgents(agents);
        return 1;
    }

    // ── 4. Feed registry rows into the store so V2 Topology has agents ──────
    feedRegEvents(store, registry, repos);

    const delegate = async (trimmed, onStatus = () => {}, signal = null) => {
        if (isWorkbenchReviewPrompt(trimmed)) {
            onStatus('Planning multi-repo review via the Workbench orchestrator…');
            let result;
            let usage = null;
            let toolCalls = 0;
            try {
                result = await runWorkbenchReviewPrompt(trimmed, {
                    signal, onUsage: value => { usage = value; }, onToolCalls: count => { toolCalls = count; },
                });
            } catch (error) {
                result = { ok: false, answer: error.message };
            }
            if (signal?.aborted) return false;
            // AC-13: `runWorkbenchReviewPrompt` always resolves a run — the
            // Control-Plane-issued one in managed mode, an explicit local one offline —
            // so there is no fallback here. A `?? randomUUID()` would re-introduce
            // exactly the silent mint this cycle removed.
            if (typeof result.runId !== 'string' || !result.runId) {
                throw new Error('Workbench review did not resolve a run identifier.');
            }
            applyTurn(store, { task: trimmed, answer: result.answer, repoName: 'Multi-repo review',
                terminalReason: result.ok ? 'success' : 'fail',
                runId: result.runId, usage, toolCalls });
            return { ok: result.ok, answer: result.answer, repoName: 'Multi-repo review' };
        }
        let worker = primaryWorker;
        let task = trimmed;
        const targeted = trimmed.match(/^@(\S+)\s+([\s\S]+)$/);
        if (targeted) {
            const match = workersByName.get(targeted[1]) ?? workersByHash.get(targeted[1]);
            if (!match) {
                const answer = `Unknown repo "${targeted[1]}" — known: ${[...workersByName.keys()].join(', ') || '(none)'}`;
                onStatus(answer);
                return { ok: false, answer };
            }
            worker = match;
            task = targeted[2].trim();
        }

        const repoName = repos.find((r) => r.hash === worker.project_hash)?.name ?? worker.id;
        onStatus(`${repoName}: delegating via orchestrator…`);
        let lastUsage = null;
        let lastToolCalls = 0;
        let dispatchRef;
        // AC-13: in MANAGED mode the Control Plane issues the run identifier; the CLI
        // must not mint one. Only the OFFLINE path (no Control Plane) names its own run,
        // because there is no server to ask. Previously this was an unconditional
        // `randomUUID()`, which made "server-issued" true of task/attempt and false of
        // the run — the identifier everything else hangs off.
        const managed = readWorkstationConfig().control_plane?.enabled === true;
        let runId;
        if (managed) {
            try {
                const { createManagedDispatch, getWorkbenchInventory } =
                    await import('../a2a/control-plane-client.mjs');
                // The run must be opened ON a registered workbench, so read the current
                // scope from the Control Plane rather than guessing one.
                const inventory = await getWorkbenchInventory();
                const workbenchId = inventory?.workbench_id;
                const identity = await createManagedDispatch({
                    agentId: orchestrator.id ?? 'orchestrator',
                    instruction: task,
                    workerId: worker.id,
                    workbenchId,
                });
                dispatchRef = identity.dispatchRef;
                runId = identity.runId;
            } catch (error) {
                const answer = `Control Plane dispatch failed: ${error.message}`;
                onStatus(answer);
                // No server-issued run exists, so the failed turn gets its own local id
                // purely for the local store record; nothing claims it is server-issued.
                applyTurn(store, {
                    task, answer, repoName, terminalReason: 'fail', runId: randomUUID(),
                });
                return { ok: false, answer, repoName };
            }
        } else {
            // Offline/local mode: there is no Control Plane to issue a run, so the local
            // store owns the identity. This is explicit, not a silent default.
            runId = randomUUID();
        }
        const result = await RemoteTriggerTool.call({
            endpoint: orchestrator.agent_card_url,
            task,
            protocol: 'a2a',
            delegateTo: worker.id,
            dispatchRef,
            onUsage: (usage) => { lastUsage = usage; },
            onToolCalls: (count) => { lastToolCalls = count; },
            onEvent: ({ marker, detail }) => {
                const ev = feedLiveToolEvent(store, marker, detail, repoName);
                if (ev?.text) onStatus(`${repoName}: ${ev.text}`);
            },
            signal,
        });
        if (signal?.aborted) return false;
        const raw = String(result).trim();
        const failed = raw.startsWith('A2A error') || raw.startsWith('Remote error') || raw.startsWith('Remote trigger error');
        const answer = failed ? raw : extractAnswer(result);
        applyTurn(store, { task, answer, repoName, terminalReason: failed ? 'fail' : 'success', usage: lastUsage, toolCalls: lastToolCalls, runId });
        return { ok: !failed, answer, repoName };
    };

    if (rustRequested && interactive) {
        const { createRustWorkbenchScreen } = await import('./rust-screen.mjs');
        const rustScreen = createRustWorkbenchScreen({ onMessage: delegate, repos, workersByHash, workersByName, cwd });
        if (rustScreen) {
            try {
                await rustScreen.done;
            } finally {
                rustScreen.dispose();
                await teardownWorkbenchAgents(agents);
            }
            return 0;
        }
    }

    // Ink owns stdin and the alternate screen for the entire interactive session.
    const screen = await createWorkbenchScreen({
        store,
        onMessage: delegate,
        onClose: () => {},
    });
    if (screen) {
        try {
            await screen.done;
        } finally {
            screen.dispose();
            await teardownWorkbenchAgents(agents);
        }
        return 0;
    }

    // ── 5. Keep-alive loop: NL → A2A, rendered into the views ────────────────
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 30;
    let currentView = '3';

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
    const nextLine = makeLineReader(rl);

    let code = 0;
    try {
        process.stdout.write(`\nWorkbench session — ${repos.length} repo(s), ${agents.workers.length + 1} agent(s).\n`);
        process.stdout.write('Keys: 0-8 switch views · j/k previous/next · q quit · /help for view names\n\n');
        renderSessionFrame(store, currentView, { cols, rows });

        for (;;) {
            process.stdout.write('› ');
            const line = await nextLine();
            if (line == null) break; // EOF (Ctrl+D / closed input)

            const trimmed = String(line).trim();
            if (!trimmed) continue;

            if (trimmed === '/quit' || trimmed === '/exit' || trimmed === 'quit' || trimmed === 'q' || trimmed === '\\q') break;
            if (trimmed === '/help' || trimmed === '?' || trimmed === 'h') {
                process.stdout.write(`${VIEW_HELP_LINES.join('\n')}\n`);
                continue;
            }

            const isView = /^[0-8]$/.test(trimmed);
            if (isView) {
                currentView = trimmed;
                renderSessionFrame(store, currentView, { cols, rows });
                continue;
            }
            if (trimmed === 'j') { currentView = shiftView(currentView, -1); renderSessionFrame(store, currentView, { cols, rows }); continue; }
            if (trimmed === 'k') { currentView = shiftView(currentView, +1); renderSessionFrame(store, currentView, { cols, rows }); continue; }

            // ── natural-language message: delegate via orchestrator ──────────
            await delegate(trimmed, message => process.stdout.write(`${message}\n`));
            currentView = '7';
            renderSessionFrame(store, currentView, { cols, rows });
        }
    } finally {
        rl.close();
        await teardownWorkbenchAgents(agents);
    }

    return code;
}

function agentOk(agents, allHealthy) {
    return Boolean(agents) && allHealthy === true;
}
