export const WORKBENCH_REPO_SPECS = Object.freeze([
  '../../sandbox/workbench-commands.mjs',
  '../../sandbox/workbench-repo.mjs',
  '../../sandbox/registry.mjs',
]);

export const WORKBENCH_STATUS_SPECS = Object.freeze([
  '../../sandbox/workbench-commands.mjs',
  '../../sandbox/workbench-status.mjs',
]);

const REPO_VERBS = Object.freeze(['add', 'list', 'update', 'remove']);

async function resolveHandler({ specs, fallbackExports }) {
  for (const spec of specs) {
    try {
      const module = await import(spec);
      for (const name of fallbackExports) {
        if (typeof module[name] === 'function') return { module, name, spec };
      }
    } catch {
    }
  }
  const err = new Error('workbench handlers unavailable (expected workbench-commands exports from src/sandbox/ — cli-sandbox shard).');
  err.name = 'ShardModuleMissing';
  throw err;
}

export function parseRepoArgs(argv) {
  const opts = {
    verb: null,
    root: null,
    rootKind: 'repository',
    rootKindSeen: false,
    access: null,
    slug: 'worker',
    port: null,
    registryPath: null,
    byId: null,
    byHash: null,
    json: false,
    kind: null,
    patch: {},
    positional: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' || arg === '--project' || arg === '--dir') opts.root = argv[++i] ?? null;
    else if (arg === '--root-kind') { opts.rootKind = argv[++i] ?? opts.rootKind; opts.rootKindSeen = true; }
    else if (arg === '--access') opts.access = argv[++i] ?? null;
    else if (arg === '--slug') opts.slug = argv[++i] ?? opts.slug;
    else if (arg === '--port') opts.port = parseInt(argv[++i], 10) || null;
    else if (arg === '--registry' || arg === '--registry-path') opts.registryPath = argv[++i] ?? null;
    else if (arg === '--by-id') opts.byId = argv[++i] ?? null;
    else if (arg === '--by-hash' || arg === '--by-project-hash') opts.byHash = argv[++i] ?? null;
    else if (arg === '--kind') opts.kind = argv[++i] ?? null;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (!arg.startsWith('-')) {
      if (!opts.verb && REPO_VERBS.includes(arg)) opts.verb = arg;
      else if (!opts.root) opts.root = arg;
      else opts.positional.push(arg);
    } else throw new Error(`Unknown workbench repo flag: ${arg}`);
  }
  if (opts.verb === 'add' && !opts.root && opts.positional.length) opts.root = opts.positional.shift();
  return opts;
}

function buildHandlerOptions(opts) {
  const base = { registryPath: opts.registryPath ?? undefined };
  if (opts.verb === 'add') {
    return {
      root: opts.root,
      rootKind: opts.rootKind,
      access: opts.access,
      slug: opts.slug,
      port: opts.port,
      ...base,
    };
  }
  if (opts.verb === 'list') return { kind: opts.kind, ...base };
  if (opts.verb === 'update') {
    const patch = {};
    if (opts.access !== null) patch.access = opts.access;
    if (opts.rootKindSeen) patch.root_kind = opts.rootKind;
    return { byId: opts.byId, byProjectHash: opts.byHash, patch, ...base };
  }
  if (opts.verb === 'remove') return { byId: opts.byId, byProjectHash: opts.byHash, ...base };
  return base;
}

export async function workbenchRepoVerb(argv, io = { out: process.stdout, err: process.stderr }) {
  const opts = parseRepoArgs(argv);
  if (opts.help) {
    io.err.write(`Usage: bahulam workbench repo add <root> [--root-kind repository|standalone|documentation] [--access read-only|read-write] [--slug worker] [--port N]\n       bahulam workbench repo list [--kind orchestrator|repository] [--json]\n       bahulam workbench repo update --by-id <id>|--by-hash <hash> [--access <v>] [--root-kind <v>]\n       bahulam workbench repo remove --by-id <id>|--by-hash <hash>\n`);
    return 0;
  }
  if (!REPO_VERBS.includes(opts.verb) || !opts.verb) {
    io.err.write('Usage: bahulam workbench repo <add|list|update|remove> [args] (see --help)\n');
    return 2;
  }
  const { module } = await resolveHandler({
    specs: WORKBENCH_REPO_SPECS,
    fallbackExports: ['runWorkbenchRepoCommand', 'handleWorkbenchRepoCommand'],
  });
  const concrete = module[`workbenchRepo${opts.verb[0].toUpperCase()}${opts.verb.slice(1)}`];
  const generic = module.runWorkbenchRepoCommand ?? module.handleWorkbenchRepoCommand;
  const handler = (typeof concrete === 'function' && concrete) || (typeof generic === 'function' && generic)
    ? (typeof concrete === 'function' ? concrete : generic)
    : null;
  if (!handler) {
    try {
      return await genericCall(module, argv, io);
    } catch (error) {
      io.err.write(`workbench repo ${opts.verb} failed: ${error.message}\n`);
      return 1;
    }
  }
  try {
    // Generic (argv, io) handlers — workbench-repo.mjs handleWorkbenchRepoCommand —
    // receive the RAW parsed argv array, never the options object, so their
    // `const args = [...argv]` contract never sees a non-iterable options object
    // (CODE-repo-dispatch regression). Concrete per-verb handlers (from
    // workbench-commands.mjs) keep the options-object signature.
    const result = typeof concrete === 'function'
      ? await handler(buildHandlerOptions(opts))
      : await handler(argv, io);
    if (opts.verb !== 'list') {
      const { syncConfiguredWorkbench } = await import('../../a2a/workbench-registration.mjs');
      const receipt = await syncConfiguredWorkbench();
      if (receipt?.workbenchId) io.err.write(`Control Plane synced ${receipt.rootIds.length} Workbench root(s).\n`);
    }
    renderRepoResult(opts, result, io);
    return 0;
  } catch (error) {
    io.err.write(`workbench repo ${opts.verb} failed: ${error.message}\n`);
    return 1;
  }
}

async function genericCall(module, argv, io) {
  const fallback = module.runWorkbenchRepoCommand ?? module.handleWorkbenchRepoCommand;
  if (typeof fallback !== 'function') throw new Error('no workbench repo handler resolved (workbenchRepoAdd|List|Update|Remove or runWorkbenchRepoCommand).');
  await fallback(argv, io);
}

function renderRepoResult(opts, result, io) {
  if (result === undefined || result === null) return;
  if (opts.json) {
    io.out.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (Array.isArray(result)) {
    if (!result.length) { io.out.write('(no registered agents)\n'); return; }
    for (const row of result) {
      io.out.write(`${row.id}\t${row.kind}\t${row.agent_slug}\t${row.root_kind ?? '-'}\t${row.access ?? '-'}\t${row.sandbox_id ?? '-'}\n`);
    }
    return;
  }
  if (typeof result === 'object') {
    io.err.write(`${Object.entries(result).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')}\n`);
  }
}

export async function workbenchStatusVerb(argv, io = { out: process.stdout, err: process.stderr }) {
  const opts = { json: false, registryPath: null, timeoutMs: 5000, help: false, controlPlane: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--control-plane') opts.controlPlane = true;
    else if (arg === '--registry' || arg === '--registry-path') opts.registryPath = argv[++i] ?? null;
    else if (arg === '--timeout-ms') opts.timeoutMs = parseInt(argv[++i], 10) || 5000;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown workbench status flag: ${arg}`);
  }
  if (opts.help) {
    io.err.write('Usage: bahulam workbench status [--json] [--timeout-ms N] [--control-plane]\n');
    return 0;
  }
  if (opts.controlPlane) {
    try {
      const { createControlPlaneHttpAdapter } = await import('../../a2a/control-plane-client.mjs');
      const inventory = await createControlPlaneHttpAdapter().getWorkbenchInventory();
      if (opts.json) {
        io.out.write(`${JSON.stringify(inventory, null, 2)}\n`);
        return 0;
      }
      io.out.write(`Control Plane Workbench ${inventory.workbench_id} · observed ${inventory.observed_at}\n`);
      for (const root of inventory.roots ?? []) {
        const runtime = (inventory.runtimes ?? []).find(item => item.agent_id === root.agent_id);
        io.out.write(`\n${root.root_id}  ${root.root_kind}  ${root.access}\n`);
        io.out.write(`  path: ${root.canonical_path}\n`);
        io.out.write(`  project hash: ${root.project_hash ?? '-'}\n`);
        io.out.write(`  worker: ${root.agent_id}\n`);
        io.out.write(`  route: ${runtime?.agent_card_url ?? 'not registered'}\n`);
        io.out.write(`  runtime: ${runtime ? `${runtime.status} · ${runtime.observed_at} · process ${runtime.process_instance_id}` : 'not registered'}\n`);
        if (!runtime) {
            io.out.write(`  hint: run \`bahulam workbench sync\` then restart the agent with \`--control-plane\`\n`);
        }
      }
      for (const runtime of inventory.runtimes ?? []) {
        if (runtime.role === 'orchestrator' || !(inventory.roots ?? []).some(root => root.agent_id === runtime.agent_id)) {
          io.out.write(`\n${runtime.agent_id}  ${runtime.role}\n`);
          io.out.write(`  route: ${runtime.agent_card_url}\n`);
          io.out.write(`  runtime: ${runtime.status} · ${runtime.observed_at} · process ${runtime.process_instance_id}\n`);
        }
      }
      if (!(inventory.roots ?? []).length && !(inventory.runtimes ?? []).length) {
        io.out.write('No Workbench roots or runtime routes have been synced for this Bahulam account.\n');
      }
      return 0;
    } catch (error) {
      io.err.write(`Control Plane Workbench status failed: ${error.message}\n`);
      return 1;
    }
  }
  const { module } = await resolveHandler({
    specs: WORKBENCH_STATUS_SPECS,
    fallbackExports: ['runWorkbenchStatusCommand', 'handleWorkbenchStatusCommand', 'workbenchStatus'],
  });
  const handler = module.workbenchStatus
    ?? module.runWorkbenchStatusCommand
    ?? module.handleWorkbenchStatusCommand;
  try {
    const result = await handler({ registryPath: opts.registryPath ?? undefined, timeoutMs: opts.timeoutMs });
    if (opts.json) {
      io.out.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const row of result.rows ?? []) {
        io.out.write(`${row.healthy ? '✓' : '✗'}\t${row.id}\t${row.kind}\t${row.agent_card_url ?? '-'}\thealth_last_verified=${row.health_last_verified ?? '-'}${row.probeError ? `\terror=${row.probeError}` : ''}\n`);
      }
      io.err.write(`status: ${result.healthy}/${result.total} healthy (${result.schema})\n`);
    }
    if (result.total > 0 && result.healthy < result.total) return 1;
    return 0;
  } catch (error) {
    io.err.write(`workbench status failed: ${error.message}\n`);
    return 1;
  }
}
