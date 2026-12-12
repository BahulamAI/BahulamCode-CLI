/**
 * Workbench session — Phase 3 of the unified workbench TUI.
 *
 * `bahulamCli-dev workbench` (bare, no subcommand):
 *   1. discover repos (current dir, or one level deep)
 *   2. auto-register + spawn agents (they STAY alive)
 *   3. render the live Ink discovery checklist (falls back to logfmt)
 *   4. enter a keep-alive input loop: natural-language → orchestrator → worker
 *   5. `/quit` tears everything down.
 *
 * This is M1: the discovery screen is live Ink; the chat loop is a plain
 * line editor that routes each message through the A2A orchestrator and prints
 * the answer. The full live orchestration timeline (V3 Run / V7 Result per-step)
 * is a later phase (delegate is a blocking request/response today).
 */

import readline from 'node:readline';
import { EventBus } from '../events/index.mjs';
import { createInteractiveApp, attachBus } from '../tui/index.mjs';
import { createStore } from '../tui/lib/store.mjs';
import { RemoteTriggerTool, readWorkbenchRegistry } from '../tools/remote-trigger.mjs';
import { runDiscovery, teardownWorkbenchAgents } from './discover.mjs';

const ORCHESTRATOR_FALLBACK_CARD = 'http://127.0.0.1:8777/.well-known/agent-card.json';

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
    if (interactive) {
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
    }

    // ── 3. Resolve orchestrator + worker→repo mapping from the registry ──────
    const registry = readWorkbenchRegistry();
    const orchestrator = registry.find((r) => r.id === 'orchestrator' && r.agent_card_url)
        ?? { agent_card_url: ORCHESTRATOR_FALLBACK_CARD };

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

    process.stdout.write(`\nWorkbench session ready — ${repos.length} repo(s), ${agents.workers.length + 1} agent(s).\n`);
    process.stdout.write(`Target a repo with @name. Commands: /quit | /exit\n\n`);

    // ── 4. Keep-alive input loop: NL → A2A ───────────────────────────────────
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
    const nextLine = makeLineReader(rl);

    let code = 0;
    try {
        process.stdout.write('› ');
        for (;;) {
            const line = await nextLine();
            if (line == null) break; // EOF (Ctrl+D / closed input)

            const trimmed = String(line).trim();
            if (!trimmed) {
                process.stdout.write('› ');
                continue;
            }
            if (trimmed === '/quit' || trimmed === '/exit' || trimmed === 'quit' || trimmed === '\\q') break;

            let worker = primaryWorker;
            let task = trimmed;
            const targeted = trimmed.match(/^@(\S+)\s+([\s\S]+)$/);
            if (targeted) {
                const match = workersByName.get(targeted[1]) ?? workersByHash.get(targeted[1]);
                if (!match) {
                    process.stdout.write(`Unknown repo "${targeted[1]}" — known: ${[...workersByName.keys()].join(', ') || '(none)'}\n`);
                    process.stdout.write('› ');
                    continue;
                }
                worker = match;
                task = targeted[2].trim();
            }

            const repoName = repos.find((r) => r.hash === worker.project_hash)?.name ?? worker.id;
            process.stdout.write(`→ ${repoName}: delegating via orchestrator…\n`);
            const result = await RemoteTriggerTool.call({
                endpoint: orchestrator.agent_card_url,
                task,
                protocol: 'a2a',
                delegateTo: worker.id,
            });
            process.stdout.write(`${result}\n\n`);
            process.stdout.write('› ');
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