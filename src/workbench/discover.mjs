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
import { projectHash } from '../core/paths.mjs';
import { repoAgentPort } from '../factory/setup.mjs';
import {
    workbenchRepoAdd, workbenchRepoList,
} from '../sandbox/workbench-commands.mjs';
import {
    spawnServeProcess, probeAgentCard, agentCardUrl,
} from '../sandbox/agent-boot.mjs';
import { defaultRegistryPath, loadAgentRegistry } from '../sandbox/registry.mjs';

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
        if (isNew) {
            process.stderr.write(`[workbench] agent_registered slug=worker port=${repoAgentPort(repo.hash)} repo=${repo.name} hash=${repo.hash}\n`);
        } else {
            process.stderr.write(`[workbench] agent_registered (existing) slug=worker port=${repoAgentPort(repo.hash)} repo=${repo.name} hash=${repo.hash}\n`);
        }
    }
    return results;
}

// ─── 1.3 — startWorkbenchAgents(repos) ─────────────────────────────────────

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
} = {}) {
    const spawnCwd = os.tmpdir(); // avoid slow plugin scan from large cwd
    const pids = [];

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
            args: extraArgs,
            env,
            log,
        });
        pids.push(proc.pid);
        workerProcs.push({ proc, repo, port, pid: proc.pid });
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
        const status = card.ok ? '✓' : '✗';
        const repoTag = target.repo ? ` repo=${target.repo}` : '';
        process.stderr.write(`[workbench] agent_probe ${status} slug=${target.slug} port=${target.port}${repoTag} ${card.ok ? 'healthy' : (card.error || 'failed')}\n`);
    }

    const allHealthy = probes.every(p => p.ok);

    // If any probe failed, kill all processes
    if (!allHealthy) {
        for (const target of [orchProc, ...workerProcs.map(w => w.proc)]) {
            try { target.child.kill('SIGINT'); } catch { /* already gone */ }
        }
        throw new Error(`Agent probe failed for: ${probes.filter(p => !p.ok).map(p => `${p.slug}:${p.port}`).join(', ')}`);
    }

    return {
        orchestrator: { pid: orchProc.pid, port: orchestratorPort, process: orchProc },
        workers: workerProcs.map(w => ({ pid: w.pid, port: w.port, repo: w.repo.name, hash: w.repo.hash, process: w.proc })),
        probes,
        allHealthy,
        pids,
    };
}

// ─── 1.4 — teardown ─────────────────────────────────────────────────────────

/**
 * Kill all spawned serve processes.
 * @param {{orchestrator: object, workers: Array}} agents
 */
export function teardownWorkbenchAgents(agents) {
    const all = [agents.orchestrator?.process, ...agents.workers.map(w => w.process)];
    for (const proc of all) {
        if (!proc) continue;
        try { proc.child.kill('SIGINT'); } catch { /* already gone */ }
    }
    process.stderr.write(`[workbench] discovery_complete teardown killed ${all.length} process(es)\n`);
}

// ─── 1.5 — runDiscover (the CLI command handler) ───────────────────────────

/**
 * `bahulamCli-dev workbench discover` — one-shot discover + register + spawn + probe + teardown.
 * Prints a summary table. Does NOT open a TUI (that's Phase 3).
 *
 * @param {string[]} argv
 * @returns {Promise<number>} exit code
 */
export async function runWorkbenchDiscover(argv = []) {
    const cwd = process.cwd();

    process.stderr.write(`[workbench] discovery starting from ${cwd}\n`);

    // Step 1: discover repos
    const repos = discoverRepos(cwd);
    if (repos.length === 0) {
        process.stderr.write(`[workbench] No git repositories found at or one level below ${cwd}\n`);
        return 1;
    }
    for (const repo of repos) {
        process.stderr.write(`[workbench] repo_discovered root=${repo.root} name=${repo.name} hash=${repo.hash}\n`);
    }
    process.stderr.write(`[workbench] discovery_complete repos_found=${repos.length}\n`);

    // Step 2: register (idempotent)
    const registrations = registerDiscoveredRepos(repos);
    const newCount = registrations.filter(r => r.isNew).length;
    process.stderr.write(`[workbench] registration_complete total=${registrations.length} new=${newCount}\n`);

    // Step 3: spawn agents + probe
    let agents;
    try {
        agents = await startWorkbenchAgents(repos);
    } catch (error) {
        process.stderr.write(`[workbench] ✗ Agent startup failed: ${error.message}\n`);
        return 1;
    }

    // Step 4: print summary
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
    lines.push(`  repos_found=${repos.length} agents_started=${agents.pids.length} all_healthy=${agents.allHealthy}`);
    lines.push('');
    process.stdout.write(lines.join('\n') + '\n');

    // Step 5: teardown (this is a one-shot test command)
    teardownWorkbenchAgents(agents);

    // Brief wait for ports to release
    await new Promise(resolve => setTimeout(resolve, 500));

    return agents.allHealthy ? 0 : 1;
}
