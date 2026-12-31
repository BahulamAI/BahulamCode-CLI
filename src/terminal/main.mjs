#!/usr/bin/env node
/**
 * Bahulam Code CLI — terminal entry point with optional Ink run/replay views.
 * The experimental tui-cache.mjs model is offline only. Production rebuild
 * counts and per-session Cargo output isolation remain unverified.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { cliVersion, startTerminalRepl } from './repl.mjs';
import {
  runDashboardCommand,
  runSessionsCommand,
  runStatsCommand,
  runHistoryCommand,
} from './analytics.mjs';
import { completeCliWords, generateShellCompletion } from './shell-completions.mjs';
import { parseArgs } from '../config/cli-args.mjs';
import * as telemetry from '../telemetry/index.mjs';
import { bahulamHome } from '../core/paths.mjs';
import { BahulamAuth as Auth } from '../auth/bahulam-auth.mjs';
import { paint } from '../ui/palette.mjs';

// ── Subcommands ──

const rawArgs = process.argv.slice(2);
const explicitText = rawArgs[0] === '--knowledge-v2-text-profile';
const explicitAgentRetrieval = rawArgs[0] === '--knowledge-v2-agent-profile';
const explicitV2 = explicitText || explicitAgentRetrieval || rawArgs[0] === '--knowledge-v2-profile';
const cliArgs = explicitV2 ? rawArgs.slice(2) : rawArgs;
const [subcommand, ...subcommandArgs] = cliArgs;

const PLUGIN_MANAGEMENT_COMMANDS = new Set([
  'validate', 'check', 'lint',
  'list', 'ls', 'remove', 'rm', 'uninstall',
  'enable', 'disable', 'info', 'inspect', 'update', 'upgrade',
  'doctor',
]);

function parsePluginArgs(argv) {
  const parsed = {
    action: null,       // 'open' (default) or a management verb
    pluginName: null,
    targetPath: null,
    source: null,       // install source: git url, tarball, local dir
    port: 0,
    open: true,
    help: false,
    json: false,
    global: true,       // install target: ~/.bahulam vs project .bahulam
    force: false,
    ref: null,          // git branch/tag/commit
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h': parsed.help = true; break;
      case '--port': parsed.port = Number(argv[++i]) || 0; break;
      case '--workbench-run':
        parsed.workbenchRun = argv[++i];
        if (!/^[a-zA-Z0-9_.:@+-]{1,160}$/.test(parsed.workbenchRun || '')) throw new Error('--workbench-run requires a Workbench run ID.');
        break;
      case '--no-open': parsed.open = false; break;
      case '--json': parsed.json = true; parsed.open = false; break;
      case '--project': parsed.global = false; break;
      case '--global': parsed.global = true; break;
      case '--force': case '-f': parsed.force = true; break;
      case '--ref': case '--tag': case '--branch': parsed.ref = argv[++i]; break;
      case '--purge': parsed.purge = true; break;
      case '--keep-data': parsed.keep_data = true; break;
      case '--no-seed': parsed.no_seed = true; break;
      case '--reseed': parsed.reseed = true; break;
      default:
        if (!arg.startsWith('-')) positional.push(arg);
        break;
    }
  }
  if (positional.length && PLUGIN_MANAGEMENT_COMMANDS.has(positional[0].toLowerCase())) {
    parsed.action = positional.shift().toLowerCase();
    if (['validate', 'check', 'lint'].includes(parsed.action)) {
      // Accepts either a directory path or an installed plugin name.
      const arg = positional.shift() || null;
      if (arg && (arg.includes('/') || fs.existsSync?.(arg))) parsed.source = arg;
      else parsed.pluginName = arg;
    }
    else if (['info', 'inspect', 'remove', 'rm', 'uninstall', 'enable', 'disable', 'update', 'upgrade', 'doctor'].includes(parsed.action)) {
      parsed.pluginName = positional.shift() || null;
    }
  } else {
    parsed.action = 'open';
    parsed.pluginName = positional.shift() || null;
    parsed.targetPath = positional.shift() || null;
  }
  return parsed;
}

function parseKeplerSubcommandArgs(command, argv) {
  const parsed = {
    command,
    workflowSubcommand: null,
    workflowSlug: null,
    workflowFile: null,
    workflowDir: null,
    agentSubcommand: null,
    agentSlug: null,
    agentDir: null,
    instruction: null,
    pattern: null,
    yes: false,
    verbose: false,
    debug: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--file':
      case '-f':
        parsed.workflowFile = argv[++i];
        break;
      case '--dir':
        if (command === 'agent') parsed.agentDir = argv[++i];
        else parsed.workflowDir = argv[++i];
        break;
      case '--instruction':
      case '--input':
      case '--print':
      case '-p':
        parsed.instruction = argv[++i];
        break;
      case '--pattern':
        parsed.pattern = argv[++i];
        break;
      case '--yes':
      case '-y':
        parsed.yes = true;
        break;
      case '--verbose':
      case '-v':
        parsed.verbose = true;
        break;
      case '--debug':
      case '-d':
        parsed.debug = true;
        parsed.verbose = true;
        break;
      default:
        if (arg.startsWith('-')) break;
        if (command === 'workflow') {
          if (!parsed.workflowSubcommand) parsed.workflowSubcommand = arg;
          else if (!parsed.workflowSlug) parsed.workflowSlug = arg;
        } else if (command === 'agent') {
          if (!parsed.agentSubcommand) parsed.agentSubcommand = arg;
          else if (!parsed.agentSlug) parsed.agentSlug = arg;
        }
        break;
    }
  }

  return parsed;
}

function detectInstallFirstRun() {
  const markerPath = path.join(bahulamHome(), '.install_marker');
  try {
    if (fs.existsSync(markerPath)) return false;
    fs.writeFileSync(markerPath, String(Date.now()), { mode: 0o600 });
    return true;
  } catch { return false; }
}

/**
 * Managed durable consumer — the SINGLE production call site of
 * `resolveTransport` (Wave 1 finding F-1: it had zero).
 *
 * Why this seam and not the three bin aliases, the TUI, resume or the daemon?
 * All of those are entry surfaces, not consumption surfaces: `bahulam`,
 * `bahulam-code` and `bahulamd` all point at *this file* (`package.json` bin),
 * the TUI and resume route through it, and the daemon spawns it. A call placed
 * in any one alias would be reachable from that alias only and would have to be
 * duplicated for the others — which is precisely the "route every path through
 * one selection boundary" defect. Placing it in the one consumer verb that owns
 * "pull durable dispatch" means: one call site, every alias reaches it, and the
 * Local/HTTP paths return before the broker library is imported.
 *
 * Exit codes follow the frozen lab contract (`contract.py`):
 *   0  consumed (or short-circuited: Local and managed+HTTP have no broker)
 *  12  missing configuration/dependency — including `nats_unavailable`, which
 *      must NEVER silently degrade to direct execution
 *  10  policy refusal (a claim receipt without a fence, or a scope conflict)
 */
async function runManagedInboxConsumer(argv) {
  const opts = {
    mode: null, transport: null, tenant: null, workbench: null, max: 1, json: false, servers: null,
    tlsCa: null, tlsCert: null, tlsKey: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--local' || arg === '--managed') opts.mode = arg === '--local' ? 'local' : 'managed';
    else if (arg === '--transport') opts.transport = argv[++i];
    else if (arg === '--tenant') opts.tenant = argv[++i];
    else if (arg === '--workbench') opts.workbench = argv[++i];
    else if (arg === '--max') opts.max = Number.parseInt(argv[++i], 10);
    else if (arg === '--servers') opts.servers = argv[++i];
    else if (arg === '--tls-ca') opts.tlsCa = argv[++i];
    else if (arg === '--tls-cert') opts.tlsCert = argv[++i];
    else if (arg === '--tls-key') opts.tlsKey = argv[++i];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: bahulam workbench consume [--local|--managed] [--transport nats|http] [--tenant T] [--workbench W] [--max N] [--servers URL] [--tls-ca PATH] [--tls-cert PATH] [--tls-key PATH] [--json]\n');
      return 0;
    }
  }

  const emit = (payload) => {
    if (opts.json) process.stdout.write(`${JSON.stringify(payload)}\n`);
    else process.stdout.write(`${payload.reason ? `${payload.reason}: ` : ''}${payload.detail ?? ''}\n`);
  };

  const refuse = (reason, detail, code) => {
    emit({ ok: false, reason, detail, exit_code: code });
    return code;
  };

  let workstation = {};
  try {
    const { readWorkstationConfig } = await import('../factory/workstation-config.mjs');
    workstation = readWorkstationConfig();
  } catch {
    workstation = {};
  }
  const controlPlaneEnabled = workstation.control_plane?.enabled !== false;
  const mode = opts.mode ?? (controlPlaneEnabled ? 'managed' : 'local');
  const transport = opts.transport
    ?? (mode === 'local' ? 'nats' : (opts.servers || process.env.BAHULAM_NATS_URL ? 'nats' : 'http'));

  if (mode === 'managed' && transport === 'nats' && !opts.tenant) {
    return refuse('LAB_CONFIG_MISSING', '--tenant is required for a durable NATS consumer', 12);
  }

  // ---- the single selection boundary (F-1) ------------------------------
  const { resolveTransport, isFallbackEligible } = await import('../a2a/transport-select.mjs');
  let adapter;
  try {
    adapter = await resolveTransport({ mode, transport });
  } catch (error) {
    if (error?.code === 'nats_unavailable') {
      // FAIL VISIBLY (F-5): a missing Managed NATS module is a missing
      // dependency, never permission to run the work locally instead.
      return refuse(
        'LAB_CONSUMER_INCOMPLETE',
        'Managed NATS transport is unavailable: the nats client module is not installed. Refusing to degrade.',
        12,
      );
    }
    if (isFallbackEligible(error)) {
      return refuse('LAB_CONSUMER_INCOMPLETE', `ambiguous transport: ${error.message}`, 13);
    }
    return refuse('LAB_CONSUMER_INCOMPLETE', error?.message ?? 'transport selection failed', 12);
  }

  if (adapter === null) {
    // Local and HTTP-only: no broker library was loaded on this path.
    emit({
      ok: true,
      mode,
      transport,
      broker: null,
      detail: mode === 'local'
        ? 'Local mode: no broker is used.'
        : 'Managed HTTP transport: no broker is used.',
    });
    return 0;
  }

  // ---- managed + nats: durable consume ---------------------------------
  let controlPlane;
  try {
    const client = await import('../a2a/control-plane-client.mjs');
    controlPlane = client.createControlPlaneHttpAdapter();
    const inventory = await client.getWorkbenchInventory();
    opts.workbench = opts.workbench
      ?? inventory?.workbench_id
      ?? inventory?.id
      ?? null;
  } catch (error) {
    return refuse('LAB_CONFIG_MISSING', `Control Plane unavailable: ${error.message}`, 12);
  }
  if (!opts.workbench) return refuse('LAB_CONFIG_MISSING', 'no Workbench scope available for the consumer', 12);

  const tlsCa = opts.tlsCa ?? process.env.BAHULAM_NATS_CA ?? null;
  const tlsCert = opts.tlsCert ?? process.env.BAHULAM_NATS_CERT ?? null;
  const tlsKey = opts.tlsKey ?? process.env.BAHULAM_NATS_KEY ?? null;
  const tls = (tlsCa || tlsCert || tlsKey)
    ? { ...(tlsCa ? { caFile: tlsCa } : {}), ...(tlsCert ? { certFile: tlsCert } : {}), ...(tlsKey ? { keyFile: tlsKey } : {}) }
    : undefined;

  const { startManagedConsumerSession } = await import('../a2a/lab/start.mjs');
  let session;
  try {
    session = await startManagedConsumerSession({
      adapter,
      controlPlane,
      tenantKey: opts.tenant,
      workbenchKey: opts.workbench,
      servers: opts.servers ?? process.env.BAHULAM_NATS_URL ?? 'nats://127.0.0.1:30302',
      tls,
      onEvent: (event) => { if (opts.json) process.stderr.write(`${JSON.stringify(event)}\n`); },
    });
  } catch (error) {
    if (error?.code === 'nats_unavailable') {
      return refuse('LAB_CONSUMER_INCOMPLETE', 'nats client module is not installed', 12);
    }
    if (error?.code === 'duplicate_subscription') {
      return refuse('LAB_CONSUMER_INCOMPLETE', error.message, 10);
    }
    return refuse('LAB_CONSUMER_INCOMPLETE', error?.message ?? 'managed consumer failed to start', 12);
  }

  try {
    const results = await session.run({ max: opts.max });
    const acked = results.filter((entry) => entry.acked).length;
    // A delivery that could not be completed for a CONFIGURATION reason — the server
    // has no fenced-result route yet, or the claim receipt carried no fence — is exit
    // 12 (missing configuration or dependency), not a readiness timeout. Anything else
    // that failed to ack is exit 13. Either way: zero acks for the failed delivery.
    const CONFIG_REASONS = new Set([
      'result_contract_absent',
      'claim_unfenced',
      'claim_identity_mismatch',
      'claim_process_mismatch',
      'claim_denied',
    ]);
    const configFailure = results.some((entry) => CONFIG_REASONS.has(entry.reason));
    emit({
      ok: acked === results.length,
      mode,
      transport,
      durable: session.durableName,
      session: session.identity.sessionId,
      consumed: results.length,
      acked,
      results,
      detail: `consume: ${acked}/${results.length} acked`,
    });
    if (acked === results.length) return 0;
    if (configFailure) {
      const failed = results.find((entry) => CONFIG_REASONS.has(entry.reason));
      return refuse('LAB_CONSUMER_INCOMPLETE', `delivery refused: ${failed.reason}`, 12);
    }
    return 13;
  } catch (error) {
    if (error?.code === 'duplicate_subscription') {
      return refuse('LAB_CONSUMER_INCOMPLETE', error.message, 10);
    }
    if (error?.code === 'result_contract_absent') {
      // The Control Plane has no fenced-result route: fail closed at 12 so a Managed
      // run can never report success having acked nothing it could not record.
      return refuse('LAB_CONSUMER_INCOMPLETE', error.message, 12);
    }
    return refuse('LAB_CONSUMER_INCOMPLETE', error?.message ?? 'durable consume failed', 12);
  } finally {
    await session.close();
  }
}

async function main() {
  if (subcommand === 'completion') {
    try { process.stdout.write(generateShellCompletion(subcommandArgs[0])); }
    catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; }
    return;
  }
  if (subcommand === '__complete') {
    const completions = completeCliWords(subcommandArgs.filter(value => value !== '--'));
    if (completions.length) process.stdout.write(`${completions.join('\n')}\n`);
    return;
  }

  // ── Telemetry bootstrap ──
  // Workbench setup is standalone-first (PRD-122 rev 4): never phone home.
  if (subcommand !== 'workbench' && process.env.BAHULAM_WORKBENCH_SETUP !== '1') {
    const _auth = new Auth();
    const _creds = _auth.loadCredentials();
    telemetry.configure(_creds.backendUrl, _creds.token);

    // Fire install_first_run on first ever CLI invocation
    if (detectInstallFirstRun()) {
      telemetry.track('install_first_run', { version: process.env.npm_package_version || '' });
    }

    // Check day7_return — fire once per install
    const configDir_ = bahulamHome();
    const installMarker_ = path.join(configDir_, '.install_marker');
    const returnFiredPath_ = path.join(configDir_, '.return_fired');
    try {
      if (fs.existsSync(installMarker_) && !fs.existsSync(returnFiredPath_)) {
        const installTime = parseInt(fs.readFileSync(installMarker_, 'utf-8').trim(), 10);
        if (!isNaN(installTime) && Date.now() - installTime >= 7 * 24 * 60 * 60 * 1000) {
          telemetry.track('day7_return', {});
          fs.writeFileSync(returnFiredPath_, '1', { mode: 0o600 });
        }
      }
    } catch {}
  }

  if (subcommand === 'dashboard') {
    // Try to open the live daemon's HTTP dashboard first
    try {
      const { findSessionForCwd } = await import('../daemon/daemonize.mjs');
      const sid = await findSessionForCwd(process.cwd());
      if (sid) {
        const { daemonSessionDir } = await import('../core/paths.mjs');
        const metaPath = path.join(daemonSessionDir(sid), 'meta.json');
        if (fs.existsSync(metaPath)) {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
          if (meta.dashboard_url) {
            process.stderr.write(paint.dim('Opening dashboard for session ' + sid + '…') + '\n');
            const { execSync } = await import('node:child_process');
            const cmd = process.platform === 'darwin' ? 'open'
                      : process.platform === 'win32' ? 'start'
                      : 'xdg-open';
            execSync(`${cmd} "${meta.dashboard_url}"`, { stdio: 'ignore', timeout: 3000 });
            process.exit(0);
            return;
          }
        }
      }
    } catch {}
    await runDashboardCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'sessions') {
    await runSessionsCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'stats') {
    await runStatsCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'history') {
    await runHistoryCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'graph') {
    const { runGraphCommand } = await import('../graph/viewer.mjs');
    await runGraphCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'workbench') {
    if (subcommandArgs.length === 0) {
      const { runWorkbenchSession } = await import('../workbench/session.mjs');
      const code = await runWorkbenchSession();
      if (typeof code === 'number') process.exit(code || 0);
      return;
    }
    if (subcommandArgs[0] === 'discover') {
      const { runWorkbenchDiscover } = await import('../workbench/discover.mjs');
      const code = await runWorkbenchDiscover(subcommandArgs.slice(1));
      if (typeof code === 'number') process.exit(code || 0);
      return;
    }
    if (subcommandArgs[0] === 'logs') {
      const { printWorkbenchLogs } = await import('../factory/workbench-logs.mjs');
      printWorkbenchLogs(subcommandArgs.slice(1));
      return;
    }
    if (subcommandArgs[0] === 'dashboard') {
      const { runWorkbenchDashboard } = await import('../factory/dashboard.mjs');
      await runWorkbenchDashboard(subcommandArgs.slice(1));
      return;
    }
    if (['send', 'delegate', 'exec', 'review'].includes(subcommandArgs[0])) {
      const { readWorkbenchRegistry, RemoteTriggerTool } = await import('../tools/remote-trigger.mjs');
      const [action, agentId, ...words] = subcommandArgs;
      const review = action === 'review';
      if (!agentId || (review ? words.length : !words.length)) {
        throw new Error(review ? 'Usage: bahulam workbench review <plan.json>' : `Usage: bahulam workbench ${action} <agent-id> <instruction>`);
      }
      const delegateTo = action === 'delegate' || action === 'exec' ? agentId : undefined;
      const operation = review ? 'review' : action === 'exec' ? 'sandbox-exec' : undefined;
      const target = review || delegateTo ? 'orchestrator' : agentId;
      const agent = readWorkbenchRegistry().find(entry => entry.id === target);
      if (!agent?.agent_card_url) throw new Error(`No Workbench agent registered with ID '${target}'.`);
      let task = words.join(' ');
      if (review) {
        const { readFile } = await import('node:fs/promises');
        const { parseReviewPlan } = await import('../factory/review.mjs');
        task = JSON.stringify(parseReviewPlan((await readFile(agentId, 'utf8')).replace(/^\uFEFF/, '')));
      }
      let dispatchRef;
      const { readWorkstationConfig } = await import('../factory/workstation-config.mjs');
      if (readWorkstationConfig().control_plane?.enabled === true) {
        const { createManagedDispatch, getWorkbenchInventory } = await import('../a2a/control-plane-client.mjs');
        // AC-13: MANAGED mode lets the Control Plane issue the run AND the task/
        // attempt/dispatch beneath it. Nothing here is minted client-side.
        const inventory = await getWorkbenchInventory();
        const identity = await createManagedDispatch({
          agentId: target,
          instruction: task,
          workerId: delegateTo,
          operation,
          workbenchId: inventory?.workbench_id,
        });
        dispatchRef = identity.dispatchRef;
      }
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.once('SIGINT', interrupt);
      try {
        const result = await RemoteTriggerTool.call({ endpoint: agent.agent_card_url, task, protocol: 'a2a', delegateTo, operation, dispatchRef, signal: controller.signal });
        process.stdout.write(`${result}\n`);
        if (controller.signal.aborted) process.exitCode = 130;
        else if (result.startsWith('A2A error:')) process.exitCode = 1;
      } finally {
        process.removeListener('SIGINT', interrupt);
      }
      return;
    }
    if (subcommandArgs[0] === 'consume' || subcommandArgs[0] === 'inbox') {
      // Managed durable consumer. This verb is the SINGLE production path that
      // reaches the transport selector; see `startManagedInboxConsumer`.
      const code = await runManagedInboxConsumer(subcommandArgs.slice(1));
      if (typeof code === 'number') process.exitCode = code;
      return;
    }
    if (subcommandArgs[0] === 'repo') {
      const { workbenchRepoVerb } = await import('../orchestration/loop/index.mjs');
      try {
        const code = await workbenchRepoVerb(subcommandArgs.slice(1));
        if (typeof code === 'number') process.exit(code || 0);
      } catch (err) {
        process.stderr.write(paint.state.danger('✗ workbench repo failed: ' + err.message) + '\n');
        process.exit(1);
      }
      return;
    }
    if (subcommandArgs[0] === 'sync') {
      try {
        const { syncConfiguredWorkbench } = await import('../a2a/workbench-registration.mjs');
        const receipt = await syncConfiguredWorkbench({ enable: true });
        process.stdout.write(`Control Plane synced ${receipt.rootIds.length} Workbench root(s) (workbench ${receipt.workbenchId}).\n`);
      } catch (err) {
        process.stderr.write(paint.state.danger('✗ workbench sync failed: ' + err.message) + '\n');
        process.exitCode = 1;
      }
      return;
    }
    if (subcommandArgs[0] === 'status' || subcommandArgs[0] === 'health') {
      const { workbenchStatusVerb } = await import('../orchestration/loop/index.mjs');
      try {
        const code = await workbenchStatusVerb(subcommandArgs.slice(1));
        if (typeof code === 'number') process.exit(code || 0);
      } catch (err) {
        process.stderr.write(paint.state.danger('✗ workbench status failed: ' + err.message) + '\n');
        process.exit(1);
      }
      return;
    }
    if (subcommandArgs[0] !== 'init') {
      process.stderr.write('Usage: bahulam workbench init [--dir <repo>] [--compose-dir <deployment>] [--sandbox-mode auto|existing|compose|disabled] [--a2a-only] [--skip-agents] [--local|--managed|--control-plane] [--dry-run]\n       bahulam workbench sync\n       bahulam workbench discover\n       bahulam workbench send <agent-id> <instruction>\n       bahulam workbench delegate <worker-id> <instruction>\n       bahulam workbench exec <worker-id> <command>\n       bahulam workbench consume [--local|--managed] [--transport nats|http] [--tenant T] [--max N]\n       bahulam workbench repo add|list|update|remove [args]\n       bahulam workbench status [--control-plane] [--json]\n');
      process.exitCode = 2;
      return;
    }
    const { runWorkbenchInit } = await import('../factory/index.mjs');
    await runWorkbenchInit(subcommandArgs.slice(1));
    return;
  }

  if (subcommand === 'run') {
    try {
      const { runLoopVerb } = await import('../orchestration/loop/index.mjs');
      const code = await runLoopVerb(subcommandArgs);
      process.exit(code || 0);
    } catch (err) {
      process.stderr.write(paint.state.danger('✗ run failed: ' + err.message) + '\n');
      process.exit(1);
    }
    return;
  }

  if (subcommand === 'replay') {
    try {
      const { replayVerb } = await import('../orchestration/loop/index.mjs');
      const code = await replayVerb(subcommandArgs);
      process.exit(code || 0);
    } catch (err) {
      process.stderr.write(paint.state.danger('✗ replay failed: ' + err.message) + '\n');
      process.exit(1);
    }
    return;
  }

  if (subcommand === 'factory') {
    process.stderr.write("Unknown command 'factory'. Use `bahulam workbench init`.\n");
    process.exitCode = 2;
    return;
  }

  if (subcommand === 'serve') {
    const { main } = await import('../a2a/serve.mjs');
    await main(subcommandArgs);
    return;
  }

  if (subcommand === 'init') {
    const { runInitCommand } = await import('./init.mjs');
    await runInitCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'skills' || subcommand === 'skill') {
    const { runSkillsCommand } = await import('./skills.mjs');
    try {
      await runSkillsCommand(subcommandArgs);
    } catch (err) {
      process.stderr.write(paint.state.danger('✗ Skills command failed: ' + err.message) + '\n');
      process.exitCode = 1;
    }
    return;
  }

  if (subcommand === 'login') {
    const { BahulamAuth } = await import('../auth/bahulam-auth.mjs');
    const auth = new BahulamAuth();
    try {
      telemetry.track('login_shown', { method: 'cli_subcommand' });
      await auth.login();
      telemetry.track('login_completed', { method: 'cli_subcommand' });
      process.stderr.write(paint.state.success('✓ Login successful!') + '\n');
      return;
    } catch (err) {
      process.stderr.write(paint.state.danger('✗ Login failed: ' + err.message) + '\n');
      process.exit(1);
    }
  }

  if (subcommand === 'logout') {
    const { BahulamAuth } = await import('../auth/bahulam-auth.mjs');
    const auth = new BahulamAuth();
    const success = auth.logout();
    if (success) {
      process.stderr.write(paint.state.success('✓ Signed out. Credentials cleared.') + '\n');
    } else {
      process.stderr.write(paint.state.warn('! No credentials to clear.') + '\n');
    }
    return;
  }

  if (subcommand === 'workflow') {
    const { handleWorkflowCommand } = await import('../commands/workflow.mjs');
    await handleWorkflowCommand(parseKeplerSubcommandArgs('workflow', subcommandArgs));
    return;
  }

  if (subcommand === 'agent') {
    const { handleAgentCommand } = await import('../commands/agent.mjs');
    await handleAgentCommand(parseKeplerSubcommandArgs('agent', subcommandArgs));
    return;
  }

  if (subcommand === 'pull') {
    const { handlePullCommand } = await import('../commands/install.mjs');
    await handlePullCommand(subcommandArgs, { cwd: process.cwd() });
    return;
  }

  if (subcommand === 'install') {
    const { handleInstallCommand } = await import('../commands/install.mjs');
    await handleInstallCommand(subcommandArgs, { cwd: process.cwd() });
    return;
  }

  if (subcommand === 'mcp') {
    const { handleMcpCommand } = await import('../commands/mcp.mjs');
    await handleMcpCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'plugin' || subcommand === 'plugins') {
    // `install`/`pull` moved to top-level. Detect the old form and redirect.
    if (subcommandArgs[0] === 'install' || subcommandArgs[0] === 'pull') {
      const verb = subcommandArgs[0];
      const rest = subcommandArgs.slice(1);
      process.stderr.write(paint.state.warn('!') + ' `bahulam plugin ' + verb + '` moved to top-level. Use:\n');
      process.stderr.write('    ' + paint.brand.data('bahulam install ' + rest.join(' ')) + '   (pack — registry, scaffolds around pi:, git/tarball/local)\n');
      process.stderr.write('    ' + paint.brand.data('bahulam pull ' + rest.join(' ')) + '      (ingredient only — pi: sources)\n');
      process.exit(2);
    }
    const args = parsePluginArgs(subcommandArgs);
    if (args.action && args.action !== 'open') {
      const { handlePluginManagementCommand } = await import('../commands/plugin-manage.mjs');
      await handlePluginManagementCommand(args, { cwd: process.cwd() });
      return;
    }
    const { handlePluginCommand } = await import('../commands/plugin.mjs');
    await handlePluginCommand(args, { cwd: process.cwd() });
    return;
  }

  if (subcommand === 'version' || subcommand === '--version' || subcommand === '-v') {
    process.stdout.write(`Bahulam Code v${cliVersion}\n`);
    return;
  }

  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    process.stderr.write(`
  Bahulam Code v${cliVersion} — Bahulam's coding agent — bahulam.ai

  Usage:
    bahulam                        Start interactive REPL
    bahulam "instruction"          Run a single instruction
    bahulam --agent <slug> -p "x"  Run a named agent (local deterministic graph)
    bahulam --workflow <name> -p   Run a named workflow (local deterministic graph)
    bahulam --headless -p "x"      Non-interactive: auto-approve, JSONL output
    bahulam --remote -p "x"        Remote backend /api/execute orchestration
    bahulam --bundled -p "x"       Local bundled backend-style orchestration
    bahulam --local -p "x"         Local npm orchestration via Bahulam Gateway
    bahulam --direct -p "x"         Local npm orchestration via provider API
    bahulam --headless -p "x" --vision screenshot.png
                              Attach an image via the vision analysis pipeline
    bahulam --resume               Resume last conversation
    bahulam dashboard              Open analytics dashboard
    bahulam graph [path]           Visualize the code reference graph in a browser
    bahulam graph --list           List repos with an indexed code graph
    bahulam workspace open [path]  Open a local browser workspace
    bahulam login                  Sign in via browser
    bahulam logout                 Sign out and clear credentials
    bahulam init                   Scaffold .bahulam config, memory, hooks, tasks
    bahulam workbench init         Set up Managed Workbench (default) + agent config; use --local for Local mode
    bahulam workbench sync         Sync registered roots with the configured Control Plane
    bahulam workbench send <id> <task>  Submit a task to a registered A2A agent
    bahulam workbench delegate <id> <task>  Route a task through the orchestrator to a registered worker
    bahulam workbench review <plan.json>   Check pinned evidence from multiple Workbench repositories
    bahulam workbench dashboard         View local A2A agents, tasks and observed usage
    bahulam workbench logs [--task <id>] [--agent <id>]  Read recent Workbench events in the terminal
    bahulam workbench exec <id> <command>   Run a command through a sandbox-enabled worker
    bahulam workbench repo add|list|update|remove  Manage Workbench registry rows (root-kind, access)
    bahulam workbench status       Probe local agents; --control-plane lists synced roots and runtime routes
    bahulam run "<task>"           Run the A2A execution loop (S1-S9)
    bahulam run --task "<task>"    Same, via flag (TTY: task typed Enter-sends; non-TTY: stdin)
    bahulam replay <transcript>    Re-render a recorded run (identical event sequence)
    bahulam serve --agent <slug> -p N   Run a Bahulam agent as an A2A server (use --local for local Gateway login)
    bahulam mcp add <name> ...     Register an MCP server
    bahulam mcp list               List registered MCP servers
    bahulam mcp login <name>      Browser sign-in for a registered MCP server
    bahulam mcp logout <name>     Delete locally stored MCP credentials
    bahulam mcp test <name>        Test an MCP server connection
    bahulam version                Show version

  Daemon:
    bahulam list               List detached daemon sessions
    bahulam attach <id>        Attach to a running daemon
    bahulam stop <id>          Stop a running daemon
    bahulam pair               Pair a device for remote access
    bahulam remote enable      Enable relay connection
    bahulam remote disable     Disable relay connection (kill switch)

  Local Workspaces:
    bahulam workspace open [path]  Start localhost workspace service
    bahulam workspace list         List recent local workspace sessions
    bahulam local open [path]      Alias for workspace open

  Packs & ingredients:
    bahulam pull pi:<name>         Pull a pi ingredient (composable, not runnable on its own)
    bahulam install pi:<name>      Pull ingredient + scaffold a full Bahulam pack around it
    bahulam install <name>         Install from awesome-bahulam-plugins
    bahulam install bahulam:<name> Explicit awesome-bahulam-plugins lookup
    bahulam install <git-url>      Install a hand-authored pack from git
    bahulam install <local-path>   Install a hand-authored pack from disk
    bahulam plugin list            List installed packs and pi ingredients
    bahulam plugin remove <name>   Remove an installed pack
    bahulam plugin <name> [path]   Open a workspace with an installed pack

  Analytics:
    bahulam sessions               List recent local sessions
    bahulam stats                  Show aggregate local session stats
    bahulam history                Show recent prompt history

  Skills:
    bahulam skills list [--all|--project]
    bahulam skills view <name> [resource]
    bahulam skills install <path-or-git-url> [--project] [--force]
    bahulam skills update <name> [--project]
    bahulam skills remove <name> [--project]

  REPL Commands:
    /help                   Show available commands
    /stats                  Session metrics (tokens, cost, tools)
    /cost                   Detailed cost breakdown by model
    /model                  Open interactive model overrides
    /model status           Show model overrides and catalog source
    /model refresh          Refresh model catalog from backend
    /model list [category]  List curated platform models
    /history                Conversation history
    /new                    Start a new session
    /clear                  Clear conversation history
    /safety                 Show safety guardrail status
    /approvals clear        Revoke all session auto-approvals
    /explore <query>        Spawn read-only codebase explorer
    /review <query>         Spawn code review agent
    /architect <query>      Spawn architecture planning agent
    /agents create <name>   Create project-local user-defined agent YAML
    /agents edit <name>     Open a local agent YAML in your editor
    /agents sync [name]     Optionally publish local agents to backend/account
    /attach <image-path>    Attach an image to next prompt
    /attach clipboard       Attach image copied to macOS/Windows clipboard
    /exit                   Exit the REPL

  Keyboard:
    Esc                     Cancel current execution
    Space                   Pause / resume execution
    Ctrl+C                  Exit

  Environment:
    BAHULAM_ENV              Set backend (local, treetop, production)
    ANTHROPIC_API_KEY       Direct Anthropic API key
    OPENROUTER_API_KEY      OpenRouter API key
    BAHULAM_CONFIG_DIR        Override config directory (default: ~/.bahulam)
    BAHULAM_CONFIG_DIR         Legacy config directory override
    BAHULAM_RECONNECT_MAX_ELAPSED_MS
                            Max reconnect window for dropped streams
    BAHULAM_TTY_MODE=stable Scrollback-safe transcript if fixed dock redraws leak
    BAHULAM_BLOCK_SEPARATOR Transcript separator: subtle (default), space, dotted, or off

  Docs: https://bahulam.ai
`);
    return;
  }

  // ── Daemon subcommands (daemon) ──

  if (subcommand === 'list') {
    const { listDaemonSessions } = await import('../daemon/session-list.mjs');
    await listDaemonSessions();
    return;
  }

  if (subcommand === 'attach') {
    const { attachToSession } = await import('../daemon/attach-client.mjs');
    await attachToSession(subcommandArgs[0]);
    return;
  }

  if (subcommand === 'stop') {
    const { stopDaemonSession } = await import('../daemon/stop-daemon.mjs');
    await stopDaemonSession(subcommandArgs[0]);
    return;
  }

  if (subcommand === 'pair') {
    const { runPairCommand } = await import('../commands/pair.mjs');
    await runPairCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'device') {
    const { runDeviceCommand } = await import('../commands/device.mjs');
    const code = await runDeviceCommand(subcommandArgs);
    process.exit(code || 0);
  }

  if (subcommand === 'remote') {
    const { runRemoteCommand } = await import('../commands/remote.mjs');
    await runRemoteCommand(subcommandArgs);
    return;
  }

  if (subcommand === 'workspace' || subcommand === 'workspaces' || subcommand === 'local') {
    const { runLocalWorkspaceCommand } = await import('../local-service/command.mjs');
    await runLocalWorkspaceCommand(subcommandArgs, { cwd: process.cwd() });
    return;
  }

  //  auto-daemon spawn.
  //   bahulam daemonize [prompt]  → fork a detached bahulam child with
  //   the socket server up. Parent waits briefly for the child's session
  //   id to appear, prints it, and exits. Attach later with `bahulam
  //   attach <sess_id>` or from a paired device via the relay.
  if (subcommand === 'daemonize') {
    const { spawnDetachedDaemon } = await import('../daemon/daemonize.mjs');
    const initialPrompt = subcommandArgs.join(' ').trim();
    const { pid, waitForSession } = spawnDetachedDaemon({
      cwd: process.cwd(),
      prompt: initialPrompt || null,
    });
    process.stderr.write(paint.dim('daemon spawned pid=' + pid + ', waiting for session id…') + '\n');
    const sid = await waitForSession();
    if (sid) {
      process.stderr.write(paint.state.success('✓') + ' ' + sid + '\n');
      process.stderr.write('  ' + paint.dim('attach:') + ' bahulam attach ' + sid + '\n');
      process.stderr.write('  ' + paint.dim('stop:  ') + ' bahulam stop ' + sid + '\n');
      process.exit(0);
    } else {
      process.stderr.write(paint.state.warn('! daemon spawned (pid ' + pid + ') but no session id visible after 15s. Check `bahulam list`.') + '\n');
      process.exit(2);
    }
  }

  //  auto-attach when a live daemon is bound to this cwd.
  // Opt-in via BAHULAM_AUTO_ATTACH=1 so existing muscle memory (bahulam →
  // fresh REPL) isn't disrupted for users who haven't opted into the daemon
  // model. `bahulam --no-attach` bypasses even with the env var set.
  const wantsAutoAttach = !explicitV2 && process.env.BAHULAM_AUTO_ATTACH === '1' && !process.argv.includes('--no-attach');
  if (wantsAutoAttach && !subcommand) {
    const { findSessionForCwd } = await import('../daemon/daemonize.mjs');
    const existing = await findSessionForCwd(process.cwd());
    if (existing) {
      process.stderr.write(paint.dim('attaching to existing daemon ' + existing + ' (BAHULAM_AUTO_ATTACH)…') + '\n');
      const { attachToSession } = await import('../daemon/attach-client.mjs');
      const code = await attachToSession(existing);
      process.exit(code || 0);
    }
  }

  // ── Headless mode (benchmarks, automation, daemonize) ──
  const args = parseArgs(cliArgs);
  // Slice D: when this process is a spawned daemon (via
  // `bahulam daemonize`), pull the initial prompt from the env var
  // rather than argv — child was spawned with stdio: 'ignore' and no
  // shell args. BAHULAM_DAEMON_SPAWNED=1 is set by daemonize.mjs.
  const daemonSpawned = process.env.BAHULAM_DAEMON_SPAWNED === '1';
  const daemonPrompt = daemonSpawned ? (process.env.BAHULAM_DAEMON_INITIAL_PROMPT || '').trim() : '';
  const effectivePrompt = args.prompt || (daemonSpawned && daemonPrompt) || '';
  const hasGraphTarget = Boolean(args.agent || args.workflow);
  if (effectivePrompt && !hasGraphTarget && !daemonSpawned) {
    const { isWorkbenchReviewPrompt, runWorkbenchReviewPrompt } = await import('../workbench/prompt-review.mjs');
    if (isWorkbenchReviewPrompt(effectivePrompt)) {
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.once('SIGINT', interrupt);
      try {
        const result = await runWorkbenchReviewPrompt(effectivePrompt, { signal: controller.signal });
        process.stdout.write(`${result.output}\n`);
        if (controller.signal.aborted) process.exitCode = 130;
        else if (!result.ok) process.exitCode = 1;
      } finally {
        process.removeListener('SIGINT', interrupt);
      }
      return;
    }
  }
  // A prompt (--print/-p or positional "instruction") or a named
  // agent/workflow is an explicit one-shot request: run it headless and
  // exit, regardless of whether stdin/stdout is a TTY. (Previously this
  // was gated on !process.stdin.isTTY, so `bahulam --print "..."` in a
  // real terminal silently opened the interactive REPL instead of running
  // the prompt. --print is documented as non-interactive.)
  if (effectivePrompt || hasGraphTarget) {
    const { runHeadless } = await import('../core/headless.mjs');
    await runHeadless({
      instruction: effectivePrompt,
      model: args.model,
      timeout: args.timeout || (args.maxTurns ? args.maxTurns * 60 : 600),
      verbose: args.verbose,
      cacheReport: args.cacheReport,
      local: args.local,
      mode: args.runtimeMode || (args.local ? 'local' : 'remote'),
      vision: args.vision,
      agent: args.agent,
      workflow: args.workflow,
      route: args.route,
      keyFromEnv: args.keyFromEnv,
    });
    return;
  }

  await startTerminalRepl();
}

async function runOwnerCommand() {
  if (!explicitV2) return main();
  const { activeTextRun, withOwnerAgentRetrieval, withOwnerCodeRun, withOwnerTextRun, v2Unsupported } = await import('../context/v2/owner-run.mjs');
  if (explicitAgentRetrieval && subcommand === 'serve') {
    const { main: serve } = await import('../a2a/serve.mjs');
    return serve(subcommandArgs, rawArgs[1]);
  }
  if (explicitText && (subcommand === 'text-index' && !subcommandArgs.length
      || subcommand === 'workbench' && subcommandArgs.length === 1 && subcommandArgs[0] === 'text-index')) {
    return withOwnerTextRun(rawArgs[1], 'index', () =>
      process.stdout.write(JSON.stringify(activeTextRun().session.initialization) + '\n'));
  }
  if (explicitText && subcommand === 'text-search') {
    const [query, file, line] = subcommandArgs;
    const request = query === '--exact' && subcommandArgs.length === 3 && /^[1-9][0-9]*$/.test(line)
      ? { selector: { path: file, line: Number(line) } }
      : subcommandArgs.length === 1 && query?.trim() && !query.startsWith('--') ? { query } : null;
    if (!request) throw v2Unsupported('Use text-search <query> or text-search --exact <path> <line>.');
    return withOwnerTextRun(rawArgs[1], 'retrieve', async () => {
      const { session, projectRoot, revision } = activeTextRun();
      const result = await session.retrieve(projectRoot, revision, { ...request, application: true });
      process.stdout.write(JSON.stringify({ initialization: session.initialization, ...result }) + '\n');
    });
  }
  if (!explicitText && !explicitAgentRetrieval && subcommand === 'workbench' && subcommandArgs.length === 1 && subcommandArgs[0] === 'code-index') {
    return withOwnerCodeRun(rawArgs[1], async () => {
      const { buildProjectIndex } = await import('../factory/indexer.mjs');
      process.stdout.write(JSON.stringify(await buildProjectIndex(fs.realpathSync.native(process.cwd()))) + '\n');
    });
  }
  const args = parseArgs(cliArgs);
  if (subcommand !== '--local' || !args.prompt || (args.runtimeMode || (args.local ? 'local' : 'remote')) !== 'local'
      || args.agent || args.workflow || args.vision?.length || (explicitText && (args.keyFromEnv || args.route === 'byok'))
      || process.env.BAHULAM_DAEMON_SPAWNED === '1'
      || process.env.BAHULAM_DAEMON_HOLD != null) {
    throw v2Unsupported(explicitText ? 'Text supports local one-shot prompts and explicit Text index/search only.'
      : 'Explicit V2 supports local one-shot prompts and Workbench code-index only.');
  }
  const { resolveGatewayUrl, resolveBackendUrl } = await import('../core/backend-url.mjs');
  const localEndpoints = [resolveGatewayUrl(), resolveBackendUrl()].every(value => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  });
  if (!localEndpoints) throw v2Unsupported('V2 requires loopback Gateway and backend endpoints.');
  if (explicitAgentRetrieval) {
    if (args.keyFromEnv || args.route === 'byok') throw v2Unsupported('Agent retrieval requires the local Gateway.');
    return withOwnerAgentRetrieval(rawArgs[1], main);
  }
  return explicitText ? withOwnerTextRun(rawArgs[1], 'retrieve', main) : withOwnerCodeRun(rawArgs[1], main);
}

runOwnerCommand().catch(err => {
  process.stderr.write(paint.state.danger('Fatal: ' + err.message) + '\n');
  process.exit(1);
});
