import path from 'node:path';
import os from 'node:os';
import { approvedWorkbenchCandidate } from '../agents/agent-spec-approvals.mjs';
import { bahulamHome } from '../core/paths.mjs';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { runSetup, findDeployDir, orchestratorAgentPort } from './setup.mjs';
import { verifyAndMergeCompose, resolveOpensandboxBuildContext, startWorkstation, OPENSANDBOX_BUILD_CONTEXT_ENV, OPENSANDBOX_HOST_PORT_ENV, opensandboxHostPort } from './compose.mjs';
import { verifyWorkstationHealth, probeWorkstationServices } from './health.mjs';
import { buildProjectIndex } from './indexer.mjs';
import { ensureWorkbenchPeerToken, peerTokenState } from './peer-auth.mjs';
import { startGeneratedAgents } from '../sandbox/agent-boot.mjs';
import { activateCompiledWorker, loadRecordedCandidate, prepareCompiledWorker, probeProfileAgent,
    recordedCompiledProfile, withCompiledInitLock } from './compiled-worker.mjs';
import { updateRegistryRow, writeAgentRegistry, defaultRegistryPath } from '../sandbox/registry.mjs';
import { publishRecord, RECORDS } from '../sandbox/bus-bridge.mjs';
import { readWorkstationConfig, writeWorkstationConfig, workstationConfigPath, SANDBOX_MODES } from './workstation-config.mjs';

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
 *    from an explicit override or the authoritative Compose service) and the
 *    measured ref + source are reported in the summary.
 *  - GAP-01: an A_init emission carrying probe_url/probe_http_status/
 *    peer_token_issued/agents_started_count/agents_total_count.
 *  - GAP-02: B_registry_row emissions happen inside setup (registry writes).
 *  - Agent servers start by default via the Q9 helper (spawn + agent-card
 *    probe; registry host_pid/started_at updated). `--skip-agents` opts out.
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
    const explicit = opts.agentSpecSource || opts.agentSpecId;
    const cwd = path.resolve(opts.dir || process.cwd());
    const maybeApproved = !explicit && opts.local && !opts.skipSetup && !opts.skipAgents;
    const reopen = maybeApproved && recordedCompiledProfile(cwd);
    const initialize = async () => {
        const approved = maybeApproved && await approvedWorkbenchCandidate(cwd);
        return initializeWorkbench(opts, Boolean(reopen), approved || null);
    };
    return (explicit || maybeApproved) && !opts.dryRun ? withCompiledInitLock(initialize) : initialize();
}

async function initializeWorkbench(opts, reopen = false, approved = null) {
    const cwd = path.resolve(opts.dir || process.cwd());
    const configPath = workstationConfigPath();
    const workstationConfig = readWorkstationConfig({ filePath: configPath });
    const controlPlaneEnabled = !opts.local && (opts.controlPlane || workstationConfig.control_plane?.enabled !== false);
    const workbenchMode = controlPlaneEnabled ? 'managed' : 'local';
    const sandboxSettings = { ...workstationConfig.sandbox };
    if (opts.sandboxMode) sandboxSettings.mode = opts.sandboxMode;
    if (opts.composeDir) sandboxSettings.compose_dir = path.resolve(opts.composeDir);
    if (!SANDBOX_MODES.includes(sandboxSettings.mode)) {
        throw new Error(`Invalid --sandbox-mode; expected one of: ${SANDBOX_MODES.join(', ')}.`);
    }
    const sandboxMode = opts.a2aOnly ? 'disabled' : sandboxSettings.mode;
    const composeDir = sandboxMode === 'disabled'
        ? null
        : (sandboxSettings.compose_dir ? path.resolve(sandboxSettings.compose_dir) : findDeployDir(cwd));
    const summary = { steps: {}, composeDir, projectDir: cwd };
    const recorded = reopen ? recordedCompiledProfile(cwd) : null;
    if (reopen && !recorded) throw new Error('Recorded compiled worker was removed before startup');
    const compiledOrchestrator = recorded?.orchestrator
        ? await loadRecordedCandidate(recorded.orchestrator, bahulamHome())
        : opts.orchestratorSpecSource && await prepareCompiledWorker({
            cwd: bahulamHome(), source: opts.orchestratorSpecSource, approvedIds: [], dryRun: opts.dryRun, orchestrator: true,
        });
    if (compiledOrchestrator) summary.steps['compiled-orchestrator'] = { ok: true, agentId: compiledOrchestrator.agentId,
        definitionHash: compiledOrchestrator.definitionHash, artifact: compiledOrchestrator.artifact };
    const active = recorded?.worker;
    if (approved && active && approved.agentId === active.definition_id
        && approved.definitionHash !== active.definition_hash && approved.definitionVersion <= active.definition_version) {
        throw new Error('Approved definition does not advance the active worker version.');
    }
    const compiledWorker = approved || (recorded ? await loadRecordedCandidate(recorded.worker, cwd)
        : (opts.agentSpecSource || opts.agentSpecId) && await prepareCompiledWorker({
            cwd, source: opts.agentSpecSource, approvedIds: opts.approvedTools, dryRun: opts.dryRun,
            agentId: opts.agentSpecId, approvedSource: opts.approvedSource, workbench: opts.workbenchDir,
        }));
    if (compiledWorker) {
        summary.steps['compiled-definition'] = { ok: true, agentId: compiledWorker.agentId,
            definitionHash: compiledWorker.definitionHash, artifact: compiledWorker.artifact };
    }

    const workstationHostPort = sandboxSettings.port || opensandboxHostPort();
    const initialHealth = sandboxMode !== 'disabled' && !opts.dryRun
        ? await probeWorkstationServices({ port: workstationHostPort, host: sandboxSettings.host })
        : [];
    const existingWorkstationHealthy = initialHealth.length > 0 && initialHealth.every(probe => probe.ok);

    if (sandboxMode === 'compose' && !composeDir) {
        throw new Error('sandbox.mode is "compose", but no deployment Compose directory was found. Set sandbox.compose_dir in workstation.json or pass --compose-dir.');
    }
    if (sandboxMode === 'existing' && !existingWorkstationHealthy && !opts.dryRun) {
        throw new Error(`sandbox.mode is "existing", but OpenSandbox is not healthy at ${sandboxSettings.host}:${workstationHostPort}. Start it and retry, or choose sandbox.mode "auto".`);
    }
    if (sandboxMode === 'auto' && !composeDir && !existingWorkstationHealthy && !opts.dryRun) {
        throw new Error(`OpenSandbox is not healthy at ${sandboxSettings.host}:${workstationHostPort}, and no deployment Compose file was found. Configure sandbox.compose_dir or start the local service.`);
    }
    const shouldManageCompose = sandboxMode === 'compose'
        || (sandboxMode === 'auto' && !existingWorkstationHealthy);
    if (shouldManageCompose && !composeDir && !opts.dryRun) {
        throw new Error('No deployment Compose file is configured. Set sandbox.compose_dir in workstation.json or pass --compose-dir.');
    }

    // A healthy local server is sufficient when init runs from an application
    // repository. When Compose is available, infer its source checkout from
    // services.opensandbox.build.context and validate the pinned Git HEAD.
    const buildContextPin = shouldManageCompose && composeDir
        ? resolveOpensandboxBuildContext({ composeDir, configuredPath: sandboxSettings.build_context })
        : null;

    // Validate the authoritative deployment before creating any project or
    // home-directory config. The second call performs the surgical merge.
    const composePreflight = shouldManageCompose && composeDir
        ? verifyAndMergeCompose({ composeDir, dryRun: true, buildContext: buildContextPin, opensandboxHostPort: workstationHostPort })
        : null;

    let peerIssued = null;
    let setupResult = null;
    if (!opts.skipSetup) {
        const r = await runSetup({ cwd, composeDir, dryRun: opts.dryRun, mode: workbenchMode,
            compiledWorker: Boolean(compiledWorker), compiledOrchestrator: Boolean(compiledOrchestrator), requestedOrchestratorPort: opts.orchestratorPort });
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
        reason: opts.skipAgents ? 'Agent servers were skipped by request.' : 'Agent servers are separate npm processes and are started by init.',
    };

    const composeResult = opts.dryRun || !shouldManageCompose || !composeDir
        ? composePreflight
        : verifyAndMergeCompose({ composeDir, dryRun: false, buildContext: buildContextPin, opensandboxHostPort: workstationHostPort });
    summary.steps['verify-compose'] = composeResult ? {
        ok: true,
        changed: !opts.dryRun && composeResult.changed,
        wouldChange: composeResult.changed,
        workstationServices: composeResult.workstationServices,
        buildContext: composeResult.buildContext ?? null,
    } : { ok: true, skipped: true };

    let workstationReused = existingWorkstationHealthy && sandboxMode !== 'compose';
    if (shouldManageCompose && composeDir && !opts.skipStart && !opts.dryRun && !workstationReused) {
        if (!existingWorkstationHealthy && await isPortInUse(workstationHostPort, sandboxSettings.host)) {
            throw new Error(`OpenSandbox host port ${workstationHostPort} is occupied by a service that failed its health check. Stop that service or set ${OPENSANDBOX_HOST_PORT_ENV} to another available port.`);
        }
        startWorkstation({ composeDir, includeTemporal: opts.includeTemporal });
    }
    if (sandboxMode === 'disabled') workstationReused = false;
    summary.steps['start-workstation'] = {
        ok: true,
        skipped: !shouldManageCompose || !composeDir || opts.skipStart || opts.dryRun || workstationReused,
        reused: workstationReused,
        reason: sandboxMode === 'disabled' ? 'Sandbox disabled by workstation settings.' : workstationReused ? 'Healthy OpenSandbox already running; reused.' : undefined,
    };

    let healthProbes = null;
    if (sandboxMode !== 'disabled' && !opts.skipHealth && !opts.dryRun) {
        const health = await verifyWorkstationHealth({ port: workstationHostPort, host: sandboxSettings.host });
        healthProbes = await probeWorkstationServices({ port: workstationHostPort, host: sandboxSettings.host });
        summary.steps['health-check'] = { ok: true, services: health };
    } else if (sandboxMode !== 'disabled' && !opts.skipHealth && opts.dryRun) {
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

    let controlPlaneReceipt = null;
    if (!opts.dryRun && controlPlaneEnabled) {
        const { syncConfiguredWorkbench } = await import('../a2a/workbench-registration.mjs');
        controlPlaneReceipt = await syncConfiguredWorkbench({ enable: opts.controlPlane });
        summary.steps['control-plane-registration'] = {
            ok: true,
            workbenchId: controlPlaneReceipt.workbenchId,
            rootsRegistered: controlPlaneReceipt.rootIds.length,
        };
    } else {
        summary.steps['control-plane-registration'] = { ok: true, skipped: true };
    }

    // Start (or reuse) the generated A2A servers by default. They are detached
    // npm processes so init can return while the workstation stays available.
    let agentsStarted = 0;
    const agentsTotal = 2; // orchestrator + repo worker (repo-explorer is not an A2A server)
    const spawnedProcesses = [];
    if (!opts.skipAgents && !opts.dryRun) {
        const workerPort = setupResult?.agentPort ?? null;
        if (workerPort == null) throw new Error('Starting A2A agents requires the completed setup step.');
        const orchestrator = compiledOrchestrator && await activateCompiledWorker({ setup: setupResult,
            candidate: compiledOrchestrator, approvedIds: [], orchestrator: true });
        const boot = orchestrator ? { probes: [{ ok: true }], processes: [] } : await startGeneratedAgents({
            workerPort,
            orchestratorPort: setupResult.orchestratorPort,
            ...(compiledWorker ? { skipWorker: true, probe: probeProfileAgent } : {}),
            orchestratorCwd: os.tmpdir(),
            workerCwd: cwd,
            extraArgs: ['--local', ...(controlPlaneEnabled ? ['--control-plane'] : [])],
            detached: true,
        });
        agentsStarted = boot.probes.filter(p => p.ok).length;
        spawnedProcesses.push(...boot.processes.map(p => ({ agent: p.agent, pid: p.pid, port: p.port })));
        const startedAt = new Date().toISOString();
        for (const p of spawnedProcesses) {
            const rowId = p.agent === 'worker' ? `repo-${setupResult.projectHash}` : 'orchestrator';
            try {
                const { registry, touched } = updateRegistryRow(
                    defaultRegistryPath(),
                    row => row.id === rowId,
                    () => ({ host_pid: p.pid, started_at: startedAt }),
                );
                if (touched) writeAgentRegistry(registry, defaultRegistryPath());
            } catch { /* registry status write is best-effort; never fails init */ }
        }
        const worker = compiledWorker && await activateCompiledWorker({ setup: setupResult, candidate: compiledWorker,
            approvedIds: recorded || approved ? compiledWorker.effectiveTools : opts.approvedTools });
        if (worker) agentsStarted++;
        summary.steps['agent-config'] = { ok: true, configured: true, started: true, processes: spawnedProcesses,
            ...(orchestrator ? { compiledOrchestrator: orchestrator } : {}),
            ...(worker ? { compiledWorker: worker } : {}) };
    }
    summary.a2aAgentsStarted = agentsStarted === agentsTotal;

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

    const workstationReady = sandboxMode === 'disabled' || Boolean(healthProbes?.length && healthProbes.every(probe => probe.ok));
    summary.ready = !opts.dryRun && !opts.skipSetup && !opts.skipIndex && !opts.skipHealth
        && workstationReady && agentsStarted === agentsTotal;
    summary.peerTokenIssued = peerIssued;
    const savedConfig = {
        ...workstationConfig,
        control_plane: {
            ...(workstationConfig.control_plane || {}),
            enabled: controlPlaneEnabled,
            ...(controlPlaneReceipt?.workbenchId ? { workbench_id: controlPlaneReceipt.workbenchId } : {}),
            ...(process.env.BAHULAM_CONTROL_PLANE_URL ? { url: process.env.BAHULAM_CONTROL_PLANE_URL } : {}),
        },
        sandbox: {
            ...sandboxSettings,
            mode: opts.a2aOnly ? sandboxSettings.mode : sandboxMode,
            compose_dir: composeDir || sandboxSettings.compose_dir || null,
            build_context: buildContextPin?.contextPath || sandboxSettings.build_context || null,
        },
    };
    writeWorkstationConfig(savedConfig, { filePath: configPath, dryRun: opts.dryRun });
    summary.workstationConfigPath = configPath;
    summary.sandbox = {
        ...savedConfig.sandbox,
        endpoint: `${sandboxSettings.host}:${workstationHostPort}`,
        reused: workstationReused,
    };
    summary.buildContextSource = buildContextPin?.source ?? (workstationReused ? 'existing-service' : null);
    summary.a2aAgentsTotal = agentsTotal;
    if (opts.json) {
        process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    } else {
        process.stderr.write(opts.dryRun
            ? '✓ Workbench init dry-run complete; no files or services changed (PRD-122 rev 4)\n'
            : `✓ Workbench init ${summary.ready ? 'ready; OpenSandbox and A2A agents are healthy' : 'configured; required setup/health/index/agent work was skipped'} (PRD-122 rev 4)\n`);
    }
    return summary;
}

function parseArgs(args) {
    const opts = { dir: null, composeDir: null, sandboxMode: null, dryRun: false, skipStart: false, skipSetup: false, skipHealth: false, skipIndex: false, force: false, includeTemporal: false, json: false, skipAgents: false, a2aOnly: false, controlPlane: false, local: false, agentSpecSource: null, agentSpecId: null, approvedSource: null, workbenchDir: null, orchestratorSpecSource: null, approvedTools: [], orchestratorPort: null };
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--dir' || a === '--project') opts.dir = args[++i];
        else if (a === '--compose-dir') opts.composeDir = args[++i];
        else if (a === '--sandbox-mode') opts.sandboxMode = args[++i];
        else if (a === '--dry-run') opts.dryRun = true;
        else if (a === '--a2a-only') opts.a2aOnly = true;
        else if (a === '--skip-start') opts.skipStart = true;
        else if (a === '--skip-setup') opts.skipSetup = true;
        else if (a === '--skip-health') opts.skipHealth = true;
        else if (a === '--skip-index') opts.skipIndex = true;
        else if (a === '--skip-agents') opts.skipAgents = true;
        else if (a === '--start-agents') opts.skipAgents = false;
        else if (a === '--control-plane' || a === '--managed') opts.controlPlane = true;
        else if (a === '--local') opts.local = true;
        else if (['--agent-spec-source', '--agent-spec-id', '--approve-source', '--workbench-dir',
            '--orchestrator-spec-source', '--approve-tool', '--orchestrator-port'].includes(a)) {
            const value = args[++i];
            if (!value || value.startsWith('--')) throw new Error(a + ' requires a value.');
            if (a === '--agent-spec-source') opts.agentSpecSource = value;
            else if (a === '--agent-spec-id') opts.agentSpecId = value;
            else if (a === '--approve-source') opts.approvedSource = value;
            else if (a === '--workbench-dir') opts.workbenchDir = value;
            else if (a === '--orchestrator-spec-source') opts.orchestratorSpecSource = value;
            else if (a === '--approve-tool') opts.approvedTools.push(value);
            else {
                opts.orchestratorPort = Number(value);
                if (!Number.isInteger(opts.orchestratorPort) || opts.orchestratorPort < 1024 || opts.orchestratorPort > 65535) {
                    throw new Error('Expected an orchestrator port between 1024 and 65535.');
                }
            }
        }
        else if (a === '--force') opts.force = true;
        else if (a === '--temporal') opts.includeTemporal = true;
        else if (a === '--json') opts.json = true;
        else if (a === 'init') { /* subcommand token */ }
        else throw new Error(`Unknown workbench init flag: ${a}`);
    }
    if (opts.local && opts.controlPlane) throw new Error('Choose either --local or a Managed-mode flag; the modes cannot be combined.');
    if (opts.agentSpecSource && opts.agentSpecId) throw new Error('Select an agent source path or a resolved ID');
    if ((opts.approvedSource || opts.workbenchDir) && !opts.agentSpecId) {
        throw new Error('--approve-source and --workbench-dir require --agent-spec-id');
    }
    if (opts.agentSpecSource || opts.agentSpecId) {
        if (!opts.local || !opts.a2aOnly || opts.skipSetup || opts.skipAgents || !opts.approvedTools.length) {
            throw new Error('Compiled startup requires --local --a2a-only and explicit --approve-tool values with setup and agents enabled.');
        }
    } else if (opts.approvedTools.length || opts.orchestratorPort || opts.orchestratorSpecSource) {
        throw new Error('--approve-tool, --orchestrator-port and --orchestrator-spec-source require a compiled repo worker.');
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
