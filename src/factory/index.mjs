import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSetup, findDeployDir } from './setup.mjs';
import { verifyAndMergeCompose, startWorkstation } from './compose.mjs';
import { verifyWorkstationHealth } from './health.mjs';
import { buildProjectIndex } from './indexer.mjs';
import { ensureWorkbenchPeerToken } from './peer-auth.mjs';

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
 */
export async function runWorkbenchInit(args = []) {
    const opts = parseArgs(args);
    const cwd = path.resolve(opts.dir || process.cwd());
    const composeDir = opts.a2aOnly ? null : (opts.composeDir ? path.resolve(opts.composeDir) : (findDeployDir(cwd) || cwd));
    const summary = { steps: {}, composeDir, projectDir: cwd };

    // Validate the authoritative deployment before creating any project or
    // home-directory config. The second call performs the surgical merge.
    const composePreflight = composeDir && verifyAndMergeCompose({ composeDir, dryRun: true });

    if (!opts.skipSetup) {
        const r = await runSetup({ cwd, composeDir, dryRun: opts.dryRun });
        if (!opts.dryRun) ensureWorkbenchPeerToken();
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

    const composeResult = opts.dryRun || !composeDir ? composePreflight : verifyAndMergeCompose({ composeDir, dryRun: false });
    summary.steps['verify-compose'] = composeResult ? {
        ok: true,
        changed: !opts.dryRun && composeResult.changed,
        wouldChange: composeResult.changed,
        workstationServices: composeResult.workstationServices,
    } : { ok: true, skipped: true };

    if (composeDir && !opts.skipStart && !opts.dryRun) {
        startWorkstation({ composeDir, includeTemporal: opts.includeTemporal });
    }
    summary.steps['start-workstation'] = { ok: true, skipped: !composeDir || opts.skipStart || opts.dryRun };

    if (composeDir && !opts.skipHealth && !opts.dryRun) {
        const health = await verifyWorkstationHealth();
        summary.steps['health-check'] = { ok: true, services: health };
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

    summary.ready = !opts.dryRun && !opts.skipSetup && !opts.skipIndex && (opts.a2aOnly || (!opts.skipStart && !opts.skipHealth));
    summary.a2aAgentsStarted = false;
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
    const opts = { dir: null, composeDir: null, dryRun: false, skipStart: false, skipSetup: false, skipHealth: false, skipIndex: false, force: false, includeTemporal: false, json: false };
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
