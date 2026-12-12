import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { runSetup, findDeployDir } from './setup.mjs';
import { verifyAndMergeCompose, resolveOpensandboxBuildContext, startWorkstation, OPENSANDBOX_BUILD_CONTEXT_ENV, OPENSANDBOX_HOST_PORT_ENV, opensandboxHostPort } from './compose.mjs';
import { verifyWorkstationHealth, probeWorkstationServices } from './health.mjs';
import { buildProjectIndex } from './indexer.mjs';
import { ensureWorkbenchPeerToken, peerTokenState } from './peer-auth.mjs';
import { startGeneratedAgents } from '../sandbox/agent-boot.mjs';
import { updateRegistryRow, defaultRegistryPath } from '../sandbox/registry.mjs';
import { publishRecord, RECORDS } from '../sandbox/bus-bridge.mjs';

export const WORKBENCH_STEP_ORDER = [
    'setup-config',
    'agent-config',
    'verify-compose',
    'start-workstation',
    'health-check',
    'build-index',
];

/**
 * `workbench init` (PRD-122 rev 4) — deterministic local workstation setup.
 * Never invokes an LLM; never owns Work Graph state. Dry-run is read-only.
 *
 * This cycle adds:
 *  - AC-2/S-2: the compose build context is a PINNED-REF checkout (resolved
 *    via resolveOpensandboxBuildContext; the unpinned sibling path is never
 *    used) and the measured ref + source are reported in the summary.
 *  - GAP-01: an A_init emission carrying probe_url/probe_http_status/
 *    peer_token_issued/agents_started_count/agents_total_count.
 *  - GAP-02: B_registry_row emissions happen inside setup (registry writes).
 *  - `--start-agents`: optional AC-2 agent boot via the Q9 helper (spawn +
 *    agent-card probe; registry host_pid/started_at updated).
 */
async function isPortInUse(port, host = '127.0.0.1', timeoutMs = 500) {
    return new Promise((resolve) => {
        const socket = net.createConnection({ port, host });
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('timeout', () => { socket.destroy(); resolve(false); });
        socket.once('error', () => resolve(false));
    });
}

export async function runWorkbenchInit(args = []) {
    const opts = parseArgs(args);
    const cwd = path.resolve(opts.dir || process.cwd());
    const composeDir = opts.a2aOnly ? null : (opts.composeDir ? path.resolve(opts.composeDir) : (findDeployDir(cwd) || cwd));
    const summary = { steps: {}, composeDir, projectDir: cwd };

    let buildContextPin = null;
    try {
        buildContextPin = composeDir ? resolveOpensandboxBuildContext() : null;
    } catch (error) {
        if (composeDir) throw error;
    }

    // Validate the authoritative deployment before creating any project or
    // home-directory config. The second call performs the surgical merge.
    const workstationHostPort = opensandboxHostPort();
    const composePreflight = composeDir && verifyAndMergeCompose({ composeDir, dryRun: true, buildContext: buildContextPin, opensandboxHostPort: workstationHostPort });

    let peerIssued = null;
    let setupResult = null;
    if (!opts.skipSetup) {
        const r = await runSetup({ cwd, composeDir, dryRun: opts.dryRun });
        setupResult = r;
        if (!opts.dryRun) {
            const outcome = ensureWorkbenchPeerToken();
            peerIssued = outcome.issued;
        }
        summary.steps['setup-config'] = {
            ok: true,
            dryRun: opts.dryRun,
            serverToml: r.serverToml,
            repoAgentDir: r.repoAgentDir,
            registryPath: r.registryPath,
            orchestratorPath: r.orchestratorPath,
            guidePath: r.guidePath,
            agentPort: r.agentPort,
            repoAgentProfileCount: r.repoAgentProfileCount,
            repoA2AServerCount: r.repoA2AServerCount,
            globalOrchestratorCount: 1,
            agentCommands: r.agentCommands,
            migrations: r.migrations,
            writes: r.writes,
        };
    } else {
        summary.steps['setup-config'] = { ok: true, skipped: true };
    }
    summary.steps['agent-config'] = {
        ok: true,
        configured: !opts.skipSetup,
        started: false,
        reason: 'Agent servers are separate npm processes; see the generated .bahulam/factory/README.md.',
    };

    const composeResult = opts.dryRun || !composeDir ? composePreflight : verifyAndMergeCompose({ composeDir, dryRun: false, buildContext: buildContextPin, opensandboxHostPort: workstationHostPort });
    summary.steps['verify-compose'] = composeResult ? {
        ok: true,
        changed: !opts.dryRun && composeResult.changed,
        wouldChange: composeResult.changed,
        workstationServices: composeResult.workstationServices,
        buildContext: composeResult.buildContext ?? null,
    } : { ok: true, skipped: true };

    if (composeDir && !opts.skipStart && !opts.dryRun) {
        if (await isPortInUse(workstationHostPort)) {
            throw new Error(`OpenSandbox host port ${workstationHostPort} is already in use (e.g. the hosted bahulam-dev sandbox-server binds 127.0.0.1:8090). Set ${OPENSANDBOX_HOST_PORT_ENV} to a free port and retry.`);
        }
        startWorkstation({ composeDir, includeTemporal: opts.includeTemporal });
    }
    summary.steps['start-workstation'] = { ok: true, skipped: !composeDir || opts.skipStart || opts.dryRun };

    let healthProbes = null;
    if (composeDir && !opts.skipHealth && !opts.dryRun) {
        const health = await verifyWorkstationHealth({ port: workstationHostPort });
        healthProbes = await probeWorkstationServices({ port: workstationHostPort });
        summary.steps['health-check'] = { ok: true, services: health };
    } else if (composeDir && !opts.skipHealth && opts.dryRun) {
        summary.steps['health-check'] = { ok: true, skipped: true, reason: 'dry-run is read-only' };
    } else {
        summary.steps['health-check'] = { ok: true, skipped: true };
    }

    if (!opts.skipIndex && !opts.dryRun) {
        const idx = await buildProjectIndex(cwd, { force: opts.force });
        summary.steps['build-index'] = { ok: true, hash: idx.hash, stats: idx.stats, index: idx.index };
    } else if (!opts.skipIndex) {
        summary.steps['build-index'] = { ok: true, skipped: true, reason: 'dry-run is read-only', wouldBuild: true };
    } else {
        summary.steps['build-index'] = { ok: true, skipped: true };
    }

    // Optional AC-2 agent boot through the Q9 spawn helper. Init remains
    // non-starting by default; with --start-agents the two generated A2A
    // servers are spawned and their agent cards probed before success.
    let agentsStarted = 0;
    const agentsTotal = 2; // orchestrator + repo worker (repo-explorer is not an A2A server)
    const spawnedProcesses = [];
    if (opts.startAgents && !opts.dryRun) {
        const workerPort = setupResult?.agentPort ?? null;
        if (workerPort == null) throw new Error('--start-agents requires the completed setup step.');
        const boot = await startGeneratedAgents({ workerPort, orchestratorPort: 8777 });
        agentsStarted = boot.probes.filter(p => p.ok).length;
        spawnedProcesses.push(...boot.processes.map(p => ({ agent: p.agent, pid: p.pid, port: p.port })));
        const startedAt = new Date().toISOString();
        for (const p of spawnedProcesses) {
            const rowId = p.agent === 'worker' ? `repo-${setupResult.projectHash}` : 'orchestrator';
            try {
                updateRegistryRow(defaultRegistryPath(), row => row.id === rowId, () => ({ host_pid: p.pid, started_at: startedAt }));
            } catch { /* registry status write is best-effort; never fails init */ }
        }
        summary.steps['agent-config'] = { ok: true, configured: true, started: true, processes: spawnedProcesses };
    }
    summary.a2aAgentsStarted = agentsStarted > 0;

    // GAP-01 A_init emission — probe facts + token/agent status (never values).
    const primaryProbe = (healthProbes && healthProbes[0]) ?? null;
    await publishRecord(RECORDS.A_INIT, {
        probe_url: primaryProbe ? primaryProbe.url : null,
        probe_http_status: primaryProbe ? primaryProbe.probeHttpStatus : null,
        peer_token_issued: peerIssued,
        agent_status: opts.dryRun ? 'not-run' : (peerIssued === null ? null : (peerTokenState() === 'valid' ? 'valid' : 'missing')),
        agents_started_count: agentsStarted,
        agents_total_count: agentsTotal,
        build_context_ref: buildContextPin ? buildContextPin.ref : null,
        build_context_source: buildContextPin ? buildContextPin.source : null,
    });

    summary.ready = !opts.dryRun && !opts.skipSetup && !opts.skipIndex && (opts.a2aOnly || (!opts.skipStart && !opts.skipHealth));
    summary.peerTokenIssued = peerIssued;
    summary.buildContextEnv = OPENSANDBOX_BUILD_CONTEXT_ENV;
    summary.a2aAgentsTotal = agentsTotal;
    if (opts.json) {
        process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    } else {
        process.stderr.write(opts.dryRun
            ? '✓ Workbench init dry-run complete; no files or services changed (PRD-122 rev 4)\n'
            : `✓ Workbench init ${summary.ready ? 'ready; A2A agent servers still need to be started' : 'configured; required setup/start/health/index work was skipped'} (PRD-122 rev 4)\n`);
    }
    return summary;
}

function parseArgs(args) {
    const opts = { dir: null, composeDir: null, dryRun: false, skipStart: false, skipSetup: false, skipHealth: false, skipIndex: false, force: false, includeTemporal: false, json: false, startAgents: false, a2aOnly: false };
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--dir' || a === '--project') opts.dir = args[++i];
        else if (a === '--compose-dir') opts.composeDir = args[++i];
        else if (a === '--dry-run') opts.dryRun = true;
        else if (a === '--a2a-only') opts.a2aOnly = true;
        else if (a === '--skip-start') opts.skipStart = true;
        else if (a === '--skip-setup') opts.skipSetup = true;
        else if (a === '--skip-health') opts.skipHealth = true;
        else if (a === '--skip-index') opts.skipIndex = true;
        else if (a === '--start-agents') opts.startAgents = true;
        else if (a === '--force') opts.force = true;
        else if (a === '--temporal') opts.includeTemporal = true;
        else if (a === '--json') opts.json = true;
        else if (a === 'init') { /* subcommand token */ }
        else throw new Error(`Unknown workbench init flag: ${a}`);
    }
    return opts;
}

// Direct-script execution: `node src/factory/index.mjs [flags]`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runWorkbenchInit(process.argv.slice(2)).catch(err => {
        process.stderr.write(`\x1b[31m✗ workbench init failed: ${err.message}\x1b[0m\n`);
        process.exit(1);
    });
}