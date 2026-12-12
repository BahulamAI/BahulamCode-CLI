/**
 * Workbench repo discovery — Phase 1 of the unified workbench TUI.
 *
 * Algorithm (per the user's spec):
 *   1. If `cwd` itself has `.git` → single repo → return [cwd].
 *   2. Else → scan ONE level deep (cwd slash children), check each immediate child
 *      for `.git`, return all matches.
 *   3. Skip node_modules, hidden dirs (except the .git check), non-dirs.
 *
 * Then: auto-register each discovered repo into the workbench registry
 * (idempotent), spawn serve processes (orchestrator + one worker per repo),
 * probe agent cards, and emit structured status events.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:net';
import { projectHash } from '../core/paths.mjs';
import { repoAgentPort } from '../factory/setup.mjs';
import {
    workbenchRepoAdd, workbenchRepoList,
} from '../sandbox/workbench-commands.mjs';
import {
    spawnServeProcess, probeAgentCard, agentCardUrl,
} from '../sandbox/agent-boot.mjs';
import { defaultRegistryPath, loadAgentRegistry } from '../sandbox/registry.mjs';
import { EventBus } from '../events/index.mjs';
import { createInteractiveApp, attachBus, createStore } from '../tui/index.mjs';

// ─── 1.1 — discoverRepos(cwd) ───────────────────────────────────────────────

const SKIP_DIRS = new Set([
    'node_modules', '.git', 'dist', 'build', '.cache', '.tmp',
    'coverage', '__pycache__', '.venv', 'venv', 'target',
]);

/**
 * Discover git repos at or one level below `cwd`.
 *
 * @param {string} cwd — the workspace directory to scan
 * @returns {Array<{root: string, name: string, hash: string}>} discovered repos
 */
export function discoverRepos(cwd = process.cwd()) {
    const resolved = path.resolve(cwd);

    // Case 1: cwd itself is a git repo
    if (fs.existsSync(path.join(resolved, '.git'))) {
        const hash = projectHash(resolved);
        return [{ root: resolved, name: path.basename(resolved), hash }];
    }

    // Case 2: scan one level deep
    let entries;
    try {
        entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
        return []; // unreadable dir
    }

    const repos = [];
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.git') continue;

        const childPath = path.join(resolved, entry.name);
        if (fs.existsSync(path.join(childPath, '.git'))) {
            const hash = projectHash(childPath);
            repos.push({ root: childPath, name: entry.name, hash });
        }
    }

    return repos;
}

/** Emit a typed discovery event onto the event hub (bus) when present. */
function emitBus(bus, kind, fields) {
    if (!bus) return;
    try { bus.emit('record', { ...fields, kind }); } catch { /* never throw into discovery */ }
}

// ─── 1.2 — registerDiscoveredRepos(repos) ──────────────────────────────────

/**
 * Register each discovered repo into the workbench registry (idempotent).
 * Skips repos that are already registered (matched by project hash).
 *
 * @param {Array<{root, name, hash}>} repos
 * @param {object} [opts]
 * @returns {Array<{row, isNew: boolean}>} registered rows
 */
export function registerDiscoveredRepos(repos, {
    registryPath = defaultRegistryPath(),
    host = '127.0.0.1',
    bus = null,
} = {}) {
    const existing = loadAgentRegistry(registryPath);
    const existingHashes = new Set(
        existing.agents
            .filter(r => r.kind === 'repository')
            .map(r => r.project_hash)
    );

    const results = [];
    for (const repo of repos) {
        const isNew = !existingHashes.has(repo.hash);
        const row = workbenchRepoAdd({
            root: repo.root,
            registryPath,
            host,
            rootKind: 'repository',
            access: 'read-write',
            slug: 'worker',
            port: repoAgentPort(repo.hash),
        });
        results.push({ row, isNew });
        const port = repoAgentPort(repo.hash);
        emitBus(bus, 'W_agent_registered', { agent_slug: 'worker', port, repo: repo.name, hash: repo.hash });
        if (isNew) {
            process.stderr.write(`[workbench] agent_registered slug=worker port=${port} repo=${repo.name} hash=${repo.hash}\n`);
        } else {
            process.stderr.write(`[workbench] agent_registered (existing) slug=worker port=${port} repo=${repo.name} hash=${repo.hash}\n`);
        }
    }
    return results;
}

// ─── 1.3 — ensureRepoWorkstationInit (auto-init OpenSandbox) ─────────────

const DEFAULT_OPENSANDBOX_BUILD_CONTEXT =
    '/home/uday/work/axplusb/task/workspace/repo_dev/Bahulam-OpenSandbox';

/**
 * A repo is sandbox-executable when it has the workstation server.toml AND an
 * `opensandbox` service in its compose — i.e. `workbench init` has been run.
 */
export function repoHasWorkstation(root) {
    const serverToml = path.join(root, 'config', 'opensandbox', 'server.toml');
    if (!fs.existsSync(serverToml)) return false;
    const composeFile = ['docker-compose.yml', 'compose.yml', 'compose.yaml']
        .map((f) => path.join(root, f))
        .find((f) => fs.existsSync(f));
    if (!composeFile) return false;
    return /^\s{2}opensandbox:\s*$/m.test(fs.readFileSync(composeFile, 'utf8'));
}

/**
 * Auto-init the workstation for a discovered repo that lacks it — compose
 * injection + server.toml write, NON-interactively (no docker up, no health,
 * no index). Best-effort: failures are reported, never fatal to the session.
 */
export async function ensureRepoWorkstationInit(root, { quiet = false } = {}) {
    if (repoHasWorkstation(root)) {
        return { initialized: false, reason: 'already-configured' };
    }
    const { runWorkbenchInit } = await import('../factory/index.mjs');
    const {
        OPENSANDBOX_BUILD_CONTEXT_ENV,
        OPENSANDBOX_HOST_PORT_ENV,
    } = await import('../factory/compose.mjs');
    const prevBuild = process.env[OPENSANDBOX_BUILD_CONTEXT_ENV];
    const prevPort = process.env[OPENSANDBOX_HOST_PORT_ENV];
    if (!process.env[OPENSANDBOX_BUILD_CONTEXT_ENV]) {
        process.env[OPENSANDBOX_BUILD_CONTEXT_ENV] = DEFAULT_OPENSANDBOX_BUILD_CONTEXT;
    }
    if (!process.env[OPENSANDBOX_HOST_PORT_ENV]) {
        process.env[OPENSANDBOX_HOST_PORT_ENV] = '8091';
    }
    try {
        await runWorkbenchInit(['--dir', root, '--skip-start', '--skip-health', '--skip-index']);
        if (!quiet) process.stderr.write(`[workbench] workstation_init ok repo=${path.basename(root)}\n`);
        return { initialized: true };
    } catch (error) {
        if (!quiet) process.stderr.write(`[workbench] workstation_init fail repo=${path.basename(root)} error=${error.message}\n`);
        return { initialized: false, error: error.message };
    } finally {
        if (prevBuild === undefined) delete process.env[OPENSANDBOX_BUILD_CONTEXT_ENV];
        else process.env[OPENSANDBOX_BUILD_CONTEXT_ENV] = prevBuild;
        if (prevPort === undefined) delete process.env[OPENSANDBOX_HOST_PORT_ENV];
        else process.env[OPENSANDBOX_HOST_PORT_ENV] = prevPort;
    }
}

// ─── 1.4 — startWorkbenchAgents(repos) ─────────────────────────────────────

/**
 * Spawn orchestrator + one worker per discovered repo, probe all cards.
 * Returns PIDs + health status. Caller owns teardown.
 *
 * @param {Array<{root, name, hash}>} repos
 * @param {object} [opts]
 * @returns {Promise<{orchestrator: object, workers: Array, allHealthy: boolean, pids: number[]}>}
 */
export async function startWorkbenchAgents(repos, {
    orchestratorPort = 8777,
    host = '127.0.0.1',
    extraArgs = ['--local'],
    env = process.env,
    log = () => {},
    bus = null,
} = {}) {
    const spawnCwd = os.tmpdir(); // avoid slow plugin scan from large cwd
    const pids = [];

    // A card from an older session must never make a failed bind look healthy.
    await assertAgentPortsAvailable([orchestratorPort, ...repos.map(repo => repoAgentPort(repo.hash))], host);

    // Spawn orchestrator
    const orchProc = spawnServeProcess({
        agent: 'orchestrator',
        port: orchestratorPort,
        host,
        cwd: spawnCwd,
        args: extraArgs,
        env,
        log,
    });
    pids.push(orchProc.pid);
    emitBus(bus, 'W_agent_started', { agent_slug: 'orchestrator', port: orchestratorPort, pid: orchProc.pid });
    process.stderr.write(`[workbench] agent_started slug=orchestrator port=${orchestratorPort} pid=${orchProc.pid}\n`);

    // Spawn one worker per repo (from the repo's registered root)
    const workerProcs = [];
    for (const repo of repos) {
        const port = repoAgentPort(repo.hash);
        const proc = spawnServeProcess({
            agent: 'worker',
            port,
            host,
            cwd: repo.root,
            args: [...extraArgs, '--sandbox-compose', path.join(repo.root, 'docker-compose.yml')],
            env,
            log,
        });
        pids.push(proc.pid);
        workerProcs.push({ proc, repo, port, pid: proc.pid });
        emitBus(bus, 'W_agent_started', { agent_slug: 'worker', port, pid: proc.pid, repo: repo.name });
        process.stderr.write(`[workbench] agent_started slug=worker port=${port} pid=${proc.pid} repo=${repo.name}\n`);
    }

    // Probe all cards with retry
    const allTargets = [
        { slug: 'orchestrator', port: orchestratorPort, url: agentCardUrl({ host, port: orchestratorPort }) },
        ...workerProcs.map(w => ({ slug: 'worker', port: w.port, url: agentCardUrl({ host, port: w.port }), repo: w.repo.name })),
    ];

    const probes = [];
    for (const target of allTargets) {
        let card = await probeAgentCard(target.url);
        for (let attempt = 0; !card.ok && attempt < 12; attempt += 1) {
            await new Promise(resolve => setTimeout(resolve, 500));
            card = await probeAgentCard(target.url);
        }
        probes.push({ ...target, ok: card.ok, httpStatus: card.httpStatus, error: card.error ?? null });
        if (card.ok) emitBus(bus, 'W_sandbox_ready', { agent_slug: target.slug, port: target.port, repo: target.repo ?? null, ok: true });
        const status = card.ok ? '✓' : '✗';
        const repoTag = target.repo ? ` repo=${target.repo}` : '';
        process.stderr.write(`[workbench] agent_probe ${status} slug=${target.slug} port=${target.port}${repoTag} ${card.ok ? 'healthy' : (card.error || 'failed')}\n`);
    }

    const allHealthy = probes.every(p => p.ok);

    // Catch a bind/startup failure that raced the port preflight and probe.
    const processes = [orchProc, ...workerProcs.map(w => w.proc)];
    const exited = await Promise.all(processes.map(proc => Promise.race([
        proc.stopped.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 250)),
    ])));

    // If any probe failed, kill all processes
    if (!allHealthy || exited.some(Boolean)) {
        for (const target of [orchProc, ...workerProcs.map(w => w.proc)]) {
            try { target.child.kill('SIGINT'); } catch { /* already gone */ }
        }
        const failed = probes.filter((p, i) => !p.ok || exited[i]).map(p => `${p.slug}:${p.port}`);
        throw new Error(`Agent startup failed for: ${failed.join(', ')}`);
    }

    return {
        orchestrator: { pid: orchProc.pid, port: orchestratorPort, process: orchProc },
        workers: workerProcs.map(w => ({ pid: w.pid, port: w.port, repo: w.repo.name, hash: w.repo.hash, process: w.proc })),
        probes,
        allHealthy,
        pids,
    };
}

export async function assertAgentPortsAvailable(ports, host = '127.0.0.1') {
    for (const port of new Set(ports)) {
        await new Promise((resolve, reject) => {
            const server = createServer();
            server.once('error', error => reject(new Error(`Port ${host}:${port} is unavailable (${error.code || error.message}); close the existing Workbench session first.`)));
            server.listen({ host, port, exclusive: true }, () => server.close(resolve));
        });
    }
}

// ─── 1.4 — teardown ─────────────────────────────────────────────────────────

/**
 * Kill all spawned serve processes.
 * @param {{orchestrator: object, workers: Array}} agents
 */
export async function teardownWorkbenchAgents(agents, { gracefulMs = 1500 } = {}) {
    const all = [agents?.orchestrator?.process, ...(agents?.workers ?? []).map((w) => w.process)].filter(Boolean);

    // Graceful SIGTERM first.
    for (const proc of all) {
        try { proc.child?.kill('SIGTERM'); } catch { /* already gone */ }
    }

    // Wait for the child to actually exit; SIGKILL any stragglers.
    await Promise.all(all.map((proc) => (async () => {
        const closed = await Promise.race([
            (proc.stopped ?? Promise.resolve(true)).then(() => true, () => true),
            new Promise((resolve) => setTimeout(() => resolve(false), gracefulMs)),
        ]);
        if (!closed) {
            try { proc.child?.kill('SIGKILL'); } catch { /* already gone */ }
        }
    })()));

    process.stderr.write(`[workbench] discovery_complete teardown stopped ${all.length} process(es)\n`);
}

// ─── 1.5 — runDiscovery (shared core) ───────────────────────────────────────

/**
 * Core discovery flow: discover → register → spawn → probe.
 * Emits typed events to `bus` (when given) and, unless `quiet`, logfmt to stderr.
 * Does NOT tear down — caller owns teardown so the TUI can show "ready" first.
 */
export async function runDiscovery(cwd, { bus = null, quiet = false } = {}) {
    const log = quiet ? () => {} : (msg) => process.stderr.write(msg);

    log(`[workbench] discovery starting from ${cwd}\n`);

    // Step 1: discover repos
    const repos = discoverRepos(cwd);
    if (repos.length === 0) {
        log(`[workbench] No git repositories found at or one level below ${cwd}\n`);
        emitBus(bus, 'W_discovery_complete', { repos_found: 0, agents_started: 0, orchestrator_port: 8777, all_healthy: false });
        return { repos, agents: null, allHealthy: false };
    }
    for (const repo of repos) {
        log(`[workbench] repo_discovered root=${repo.root} name=${repo.name} hash=${repo.hash}\n`);
        emitBus(bus, 'W_repo_discovered', { name: repo.name, root: repo.root, hash: repo.hash });
    }

    // Step 2: register (idempotent)
    const registrations = registerDiscoveredRepos(repos, { bus });
    const newCount = registrations.filter((r) => r.isNew).length;
    log(`[workbench] registration_complete total=${registrations.length} new=${newCount}\n`);

    // Step 2.5: auto-init workstation (compose + server.toml) for un-init'd repos
    for (const repo of repos) {
        const init = await ensureRepoWorkstationInit(repo.root, { quiet });
        if (init.initialized) {
            emitBus(bus, 'W_repo_discovered', { name: repo.name, root: repo.root, hash: repo.hash, initialized: true });
        }
    }

    // Step 3: spawn agents + probe
    let agents;
    try {
        agents = await startWorkbenchAgents(repos, { bus });
    } catch (error) {
        log(`[workbench] ✗ Agent startup failed: ${error.message}\n`);
        emitBus(bus, 'W_discovery_complete', { repos_found: repos.length, agents_started: 0, orchestrator_port: 8777, all_healthy: false });
        return { repos, agents: null, allHealthy: false, error };
    }

    emitBus(bus, 'W_discovery_complete', {
        repos_found: repos.length,
        agents_started: agents.pids.length,
        orchestrator_port: agents.orchestrator?.port ?? 8777,
        all_healthy: agents.allHealthy,
    });
    log(`[workbench] discovery_complete repos_found=${repos.length} agents_started=${agents.pids.length} all_healthy=${agents.allHealthy}\n`);

    return { repos, agents, allHealthy: agents.allHealthy };
}

// ─── 1.6 — CLI command handler ──────────────────────────────────────────────

/**
 * `bahulamCli-dev workbench discover [--tui | --plain]`
 *  - `--tui`: render the live discovery checklist (Ink). Falls back to logfmt when no TTY/Ink.
 *  - otherwise: one-shot logfmt + summary table, then teardown.
 */
export async function runWorkbenchDiscover(argv = []) {
    const cwd = process.cwd();
    if (argv.includes('--tui') && process.stdout.isTTY) {
        return tuiDiscover(cwd);
    }
    return logfmtDiscover(cwd);
}

/** Non-interactive logfmt + summary table path (tears down at the end). */
async function logfmtDiscover(cwd) {
    const { repos, agents, allHealthy } = await runDiscovery(cwd, { bus: null, quiet: false });
    if (!agents) return 1;

    const lines = [
        '',
        '  ┌─────────────────────────────────────────────────────────────────────┐',
        '  │ Workbench Discovery Summary                                         │',
        '  ├──────────────┬──────────┬────────┬───────────────────────────────────┤',
        '  │ Agent        │ Port     │ Status │ Repo                              │',
        '  ├──────────────┼──────────┼────────┼───────────────────────────────────┤',
    ];
    for (const p of agents.probes) {
        const status = p.ok ? '✓ healthy' : '✗ failed';
        const repo = p.repo || '-';
        lines.push(`  │ ${p.slug.padEnd(12)} │ ${String(p.port).padEnd(8)} │ ${status.padEnd(6)} │ ${repo.padEnd(33)} │`);
    }
    lines.push('  └──────────────┴──────────┴────────┴───────────────────────────────────┘');
    lines.push(`  repos_found=${repos.length} agents_started=${agents.pids.length} all_healthy=${allHealthy}`);
    lines.push('');
    process.stdout.write(lines.join('\n') + '\n');

    await teardownWorkbenchAgents(agents);
    return allHealthy ? 0 : 1;
}

/** Interactive Ink discovery-checklist path. Degrades to logfmt when Ink is unavailable. */
async function tuiDiscover(cwd) {
    const bus = new EventBus();
    const store = createStore();
    store.discovery.active = true;

    const app = await createInteractiveApp({ store, stdout: process.stdout, stderr: process.stderr, stdin: process.stdin });
    if (app.mode !== 'ink') {
        app.close?.();
        return logfmtDiscover(cwd);
    }

    const unsub = attachBus(bus, (event) => { try { app.feed(event); } catch { /* ignore */ } });
    const { agents, allHealthy } = await runDiscovery(cwd, { bus, quiet: true });

    let exitCode = allHealthy ? 0 : 1;
    if (agents) {
        // Let the "ready" frame render briefly before teardown.
        await new Promise((resolve) => setTimeout(resolve, 700));
        await teardownWorkbenchAgents(agents);
        await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (typeof unsub?.unsubscribe === 'function') unsub.unsubscribe();
    app.close?.();
    return exitCode;
}
