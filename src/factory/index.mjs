import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSetup, findDeployDir } from './setup.mjs';
import { verifyAndMergeCompose, startWorkstation } from './compose.mjs';
import { verifyWorkstationHealth } from './health.mjs';
import { buildProjectIndex } from './indexer.mjs';

export const FACTORY_STEP_ORDER = [
    'setup-config',
    'verify-compose',
    'start-workstation',
    'health-check',
    'build-index',
];

/**
 * `factory init` (PRD-122 rev 3) — deterministic workstation setup.
 * Never invokes an LLM; never owns Work Graph state. Fail-closed at every step.
 */
export async function runFactoryInit(args = []) {
    const opts = parseArgs(args);
    const cwd = path.resolve(opts.dir || process.cwd());
    const composeDir = opts.composeDir ? path.resolve(opts.composeDir) : (findDeployDir(cwd) || cwd);
    const a2aDir = opts.a2aDir ? path.resolve(opts.a2aDir) : path.join(path.dirname(composeDir), 'POC', 'Bahulam-a2a-poc');

    const summary = { steps: {}, composeDir, projectDir: cwd };

    if (!opts.skipSetup) {
        const r = await runSetup({ cwd, composeDir, a2aDir, dryRun: opts.dryRun });
        summary.steps['setup-config'] = { ok: true, serverToml: r.serverToml };
    } else {
        summary.steps['setup-config'] = { ok: true, skipped: true };
    }

    const composeResult = verifyAndMergeCompose({ composeDir, dryRun: opts.dryRun });
    summary.steps['verify-compose'] = {
        ok: true,
        changed: composeResult.changed,
        workstationServices: composeResult.workstationServices,
    };

    if (!opts.skipStart && !opts.dryRun) {
        startWorkstation({ composeDir, a2aDir, includeTemporal: opts.includeTemporal });
    }
    summary.steps['start-workstation'] = { ok: true, skipped: opts.skipStart || opts.dryRun };

    if (!opts.skipHealth && !opts.dryRun) {
        const health = await verifyWorkstationHealth();
        summary.steps['health-check'] = { ok: true, services: health };
    } else {
        summary.steps['health-check'] = { ok: true, skipped: true };
    }

    if (!opts.skipIndex) {
        const idx = await buildProjectIndex(cwd, { force: opts.force });
        summary.steps['build-index'] = { ok: true, hash: idx.hash, stats: idx.stats, index: idx.index };
    } else {
        summary.steps['build-index'] = { ok: true, skipped: true };
    }

    summary.ready = !opts.dryRun;
    if (opts.json) {
        process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    } else {
        process.stderr.write('✓ Workstation factory init complete (PRD-122 rev 3)\n');
    }
    return summary;
}

function parseArgs(args) {
    const opts = { dir: null, composeDir: null, a2aDir: null, dryRun: false, skipStart: false, skipSetup: false, skipHealth: false, skipIndex: false, force: false, includeTemporal: false, json: false };
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--dir' || a === '--project') opts.dir = args[++i];
        else if (a === '--compose-dir') opts.composeDir = args[++i];
        else if (a === '--a2a-dir') opts.a2aDir = args[++i];
        else if (a === '--dry-run') opts.dryRun = true;
        else if (a === '--skip-start') opts.skipStart = true;
        else if (a === '--skip-setup') opts.skipSetup = true;
        else if (a === '--skip-health') opts.skipHealth = true;
        else if (a === '--skip-index') opts.skipIndex = true;
        else if (a === '--force') opts.force = true;
        else if (a === '--temporal') opts.includeTemporal = true;
        else if (a === '--json') opts.json = true;
        else if (a === 'init') { /* subcommand token */ }
        else throw new Error(`Unknown factory init flag: ${a}`);
    }
    return opts;
}

// Direct-script execution: `node src/factory/index.mjs [flags]`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runFactoryInit(process.argv.slice(2)).catch(err => {
        process.stderr.write(`\x1b[31m✗ factory init failed: ${err.message}\x1b[0m\n`);
        process.exit(1);
    });
}