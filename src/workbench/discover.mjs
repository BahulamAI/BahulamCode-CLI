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
import { repoAgentPort, orchestratorAgentPort } from '../factory/setup.mjs';
import {
    workbenchRepoAdd, workbenchRepoList,
} from '../sandbox/workbench-commands.mjs';
import {
    spawnServeProcess, probeAgentCard, agentCardUrl, terminateAgentOnPort,
} from '../sandbox/agent-boot.mjs';
import { defaultRegistryPath, loadAgentRegistry, writeAgentRegistry } from '../sandbox/registry.mjs';
import { activateWorkbenchRoutes } from '../factory/workbench-routes.mjs';
import { EventBus } from '../events/index.mjs';
import { readWorkstationConfig } from '../factory/workstation-config.mjs';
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
    mode = 'local',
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
            port: repoAgentPort(repo.hash, mode),
        });
        results.push({ row, isNew });
        const port = repoAgentPort(repo.hash, mode);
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
    // Local Workbench execution needs a per-repository agent definition before
    // starting its worker. It must not require a separate OpenSandbox Compose
    // profile for every discovered repo; sandbox setup remains an explicit
    // workstation-init choice.
    if (process.env.BAHULAM_ENV === 'local') {
        try {
            await runWorkbenchInit(['--dir', root, '--a2a-only', '--skip-agents', '--skip-health', '--skip-index']);
            if (!quiet) process.stderr.write(`[workbench] agent_config_init ok repo=${path.basename(root)}\n`);
            return { initialized: true, reason: 'local-a2a-only' };
        } catch (error) {
            if (!quiet) process.stderr.write(`[workbench] agent_config_init fail repo=${path.basename(root)} error=${error.message}\n`);
            return { initialized: false, error: error.message };
        }
    }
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
    orchestratorPort = null,
    host = '127.0.0.1',
    extraArgs = ['--local'],
    env = process.env,
    log = () => {},
    bus = null,
    probe = probeAgentCard,
    sandboxCompose = null,
    spawnProcess = spawnServeProcess,
    assertPortsAvailable = assertAgentPortsAvailable,
} = {}) {
    const mode = extraArgs.includes('--control-plane') ? 'managed' : 'local';
    orchestratorPort ??= orchestratorAgentPort(mode, { env });
    const spawnCwd = os.tmpdir(); // avoid slow plugin scan from large cwd
    const pids = [];
    const allTargets = [
        { slug: 'orchestrator', port: orchestratorPort, url: agentCardUrl({ host, port: orchestratorPort }) },
        ...repos.map(repo => {
            const port = repoAgentPort(repo.hash, mode);
            return { slug: 'worker', port, url: agentCardUrl({ host, port }), repo: repo.name, repoRow: repo };
        }),
    ];

    const probes = new Map();
    const requireManaged = extraArgs.includes('--control-plane');
    const spawnTargets = [];
    for (const target of allTargets) {
        const card = await probe(target.url);
        const expectedName = target.slug === 'orchestrator' ? 'Bahulam agent:orchestrator' : 'Bahulam agent:worker';
        if (card.ok && card.name === expectedName && card.local === true) {
            if (requireManaged && !card.managed) {
                await terminateAgentOnPort(target.port, host);
                process.stderr.write(`[workbench] agent_replaced ✓ slug=${target.slug} port=${target.port} (replaced stale non-managed agent)\n`);
                spawnTargets.push(target);
                continue;
            }
            if ((card.managed === true) !== requireManaged) {
                const runningMode = card.managed === true ? 'Managed' : 'Local';
                const requestedMode = requireManaged ? 'Managed' : 'Local';
                throw new Error(`Workbench agent on ${target.url} is running in ${runningMode} mode, but this Workbench uses ${requestedMode} mode; stop it and rerun Workbench discovery.`);
            }
            probes.set(target.port, { ...target, ok: true, httpStatus: card.httpStatus, reused: true });
            const repoTag = target.repo ? ` repo=${target.repo}` : '';
            process.stderr.write(`[workbench] agent_reused ✓ slug=${target.slug} port=${target.port}${repoTag}\n`);
        } else {
            if (card.ok && card.name === expectedName && card.local !== true) {
                throw new Error(`Workbench agent on ${target.url} is running without --local; stop the old agent and rerun workbench init.`);
            }
            spawnTargets.push(target);
        }
    }

    // Only claim ports for agents that are missing. This lets the full-screen
    // Workbench session reuse the servers started by `workbench init`.
    await assertPortsAvailable(spawnTargets.map(target => target.port), host);
    const spawned = new Map();
    for (const target of spawnTargets) {
        const proc = spawnProcess({
            agent: target.slug,
            port: target.port,
            host,
            cwd: target.slug === 'orchestrator' ? spawnCwd : target.repoRow.root,
            args: target.slug === 'worker' && sandboxCompose
                ? [...extraArgs, '--sandbox-compose', sandboxCompose] : [...extraArgs],
            env,
            log,
        });
        spawned.set(target.port, proc);
        pids.push(proc.pid);
        emitBus(bus, 'W_agent_started', { agent_slug: target.slug, port: target.port, pid: proc.pid, repo: target.repo ?? null });
        process.stderr.write(`[workbench] agent_started slug=${target.slug} port=${target.port} pid=${proc.pid}${target.repo ? ` repo=${target.repo}` : ''}\n`);
    }

    for (const target of allTargets) {
        const proc = spawned.get(target.port);
        let card = probes.get(target.port)?.ok ? { ok: true, local: true, httpStatus: probes.get(target.port).httpStatus, name: `Bahulam agent:${target.slug}` } : null;
        const attempts = proc ? 60 : 1;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            if (card) break;
            card = await probe(target.url);
            const expectedName = target.slug === 'orchestrator' ? 'Bahulam agent:orchestrator' : 'Bahulam agent:worker';
            if (card.ok && card.name === expectedName && card.local === true) break;
            card = null;
            if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 500));
        }
        const expectedName = target.slug === 'orchestrator' ? 'Bahulam agent:orchestrator' : 'Bahulam agent:worker';
        const ok = Boolean(card?.ok && card.name === expectedName && card.local === true);
        probes.set(target.port, { ...target, ok, httpStatus: card?.httpStatus ?? null, error: ok ? null : (card?.error ?? 'Agent Card did not become healthy'), reused: !proc });
        if (ok) emitBus(bus, 'W_sandbox_ready', { agent_slug: target.slug, port: target.port, repo: target.repo ?? null, ok: true });
        const status = ok ? '✓' : '✗';
        const repoTag = target.repo ? ` repo=${target.repo}` : '';
        process.stderr.write(`[workbench] agent_probe ${status} slug=${target.slug} port=${target.port}${repoTag} ${ok ? 'healthy' : probes.get(target.port).error}\n`);
    }

    const probeRows = allTargets.map(target => probes.get(target.port));
    const allHealthy = probeRows.every(p => p.ok);

    // Catch a bind/startup failure that raced the port preflight and probe.
    const processes = [...spawned.values()];
    const exited = await Promise.all(processes.map(proc => Promise.race([
        proc.stopped.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 250)),
    ])));

    // If any probe failed, kill only processes created by this discovery.
    if (!allHealthy || exited.some(Boolean)) {
        for (const proc of processes) {
            try { proc.child.kill('SIGINT'); } catch { /* already gone */ }
        }
        const failed = probeRows.filter(p => !p.ok).map(p => `${p.slug}:${p.port}`);
        throw new Error(`Agent startup failed for: ${failed.join(', ')}`);
    }

    const orchestrator = allTargets[0];
    return {
        orchestrator: { pid: spawned.get(orchestrator.port)?.pid ?? null, port: orchestratorPort, process: spawned.get(orchestratorPort) ?? null },
        workers: allTargets.slice(1).map(target => ({ pid: spawned.get(target.port)?.pid ?? null, port: target.port, repo: target.repo, hash: target.repoRow.hash, process: spawned.get(target.port) ?? null })),
        probes: probeRows,
        allHealthy,
        pids,
        healthyCount: probeRows.filter(probe => probe.ok).length,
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
    const workstationConfig = readWorkstationConfig();
    const managed = workstationConfig.control_plane?.enabled === true;
    const mode = managed ? 'managed' : 'local';

    log(`[workbench] discovery starting from ${cwd}\n`);

    // Step 1: discover repos
    const repos = discoverRepos(cwd);
    if (repos.length === 0) {
        log(`[workbench] No git repositories found at or one level below ${cwd}\n`);
        emitBus(bus, 'W_discovery_complete', { repos_found: 0, agents_started: 0, orchestrator_port: orchestratorAgentPort(mode), all_healthy: false });
        return { repos, agents: null, allHealthy: false };
    }
    for (const repo of repos) {
        log(`[workbench] repo_discovered root=${repo.root} name=${repo.name} hash=${repo.hash}\n`);
        emitBus(bus, 'W_repo_discovered', { name: repo.name, root: repo.root, hash: repo.hash });
    }

    // Step 2: register (idempotent)
    const registrations = registerDiscoveredRepos(repos, { bus, mode });
    const newCount = registrations.filter((r) => r.isNew).length;
    log(`[workbench] registration_complete total=${registrations.length} new=${newCount}\n`);

    // Step 2.5: auto-init workstation (compose + server.toml) for un-init'd repos
    for (const repo of repos) {
        const init = await ensureRepoWorkstationInit(repo.root, { quiet });
        if (init.initialized) {
            emitBus(bus, 'W_repo_discovered', { name: repo.name, root: repo.root, hash: repo.hash, initialized: true });
        }
    }

    // Step 3: publish the configured roots before managed processes register.
    let agents;
    try {
        const sandbox = workstationConfig.sandbox;
        if (['compose', 'existing'].includes(sandbox?.mode) && !sandbox.compose_dir) {
            throw new Error('Configured sandbox execution requires sandbox.compose_dir for Workbench discovery.');
        }
        const sandboxCompose = sandbox?.mode !== 'disabled' && sandbox?.compose_dir
            ? path.join(sandbox.compose_dir, 'docker-compose.yml') : null;
        const registry = activateWorkbenchRoutes(loadAgentRegistry(), mode);
        writeAgentRegistry(registry);
        if (managed) {
            const { syncConfiguredWorkbench } = await import('../a2a/workbench-registration.mjs');
            await syncConfiguredWorkbench();
        }
        // Step 4: spawn agents + probe.
        agents = await startWorkbenchAgents(repos, {
            bus,
            sandboxCompose,
            extraArgs: ['--local', ...(managed ? ['--control-plane'] : [])],
        });
    } catch (error) {
        log(`[workbench] ✗ Agent startup failed: ${error.message}\n`);
        emitBus(bus, 'W_discovery_complete', { repos_found: repos.length, agents_started: 0, orchestrator_port: orchestratorAgentPort(mode), all_healthy: false });
        return { repos, agents: null, allHealthy: false, error };
    }

    emitBus(bus, 'W_discovery_complete', {
        repos_found: repos.length,
        agents_started: agents.pids.length,
        agents_healthy: agents.healthyCount,
        orchestrator_port: agents.orchestrator?.port ?? orchestratorAgentPort(mode),
        all_healthy: agents.allHealthy,
    });
    log(`[workbench] discovery_complete repos_found=${repos.length} agents_started=${agents.pids.length} agents_healthy=${agents.healthyCount} all_healthy=${agents.allHealthy}\n`);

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
    lines.push(`  repos_found=${repos.length} agents_started=${agents.pids.length} agents_healthy=${agents.healthyCount} all_healthy=${allHealthy}`);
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
