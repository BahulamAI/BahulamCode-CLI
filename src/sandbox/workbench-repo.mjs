import {
    workbenchRepoAdd, workbenchRepoList, workbenchRepoUpdate, workbenchRepoRemove,
} from './workbench-commands.mjs';

// Re-export the concrete per-verb handlers so the cli-loop dispatch resolves
// `workbenchRepoAdd|List|Update|Remove` and calls them with its parsed options
// (--by-id/--by-hash, --root, --root-kind, --json) instead of falling back to
// handleWorkbenchRepoCommand's own, incompatible raw-argv flag parsing.
export { workbenchRepoAdd, workbenchRepoList, workbenchRepoUpdate, workbenchRepoRemove };

/**
 * `workbench repo` command handler (AC-16). Consumed by the cli-loop shard's
 * verb dispatch (`workbenchRepoVerb` → `handleWorkbenchRepoCommand(argv, io)`).
 * Returns the process exit code; all output goes through the injected io.
 */

const VERBS = new Set(['add', 'list', 'update', 'remove']);

export function handleWorkbenchRepoCommand(argv, io = { out: process.stdout, err: process.stderr }) {
    const args = [...argv];
    const verb = args.find(a => VERBS.has(a));
    const opts = parseOptions(args);
    try {
        switch (verb) {
            case 'list': {
                const rows = workbenchRepoList({ kind: null });
                io.out.write(`${renderRows(rows)}\n`);
                return 0;
            }
            case 'add': {
                requireFlag(opts, 'root', 'workbench repo add --root <path>');
                const row = workbenchRepoAdd({
                    root: opts.root,
                    rootKind: opts.kind ?? 'repository',
                    access: opts.readOnly ? 'read-only' : opts.access,
                    slug: opts.slug ?? 'worker',
                    port: opts.port ? Number(opts.port) : null,
                });
                io.out.write(`${JSON.stringify(row, null, 2)}\n`);
                return 0;
            }
            case 'update': {
                if (!opts.id && !opts.projectHash) throw new Error('workbench repo update requires --id or --project-hash.');
                const patch = {};
                if (opts.access) patch.access = opts.access;
                if (opts.readOnly) patch.access = 'read-only';
                if (opts.kind) patch.root_kind = opts.kind;
                if (opts.slug) patch.agent_slug = opts.slug;
                const result = workbenchRepoUpdate({ byId: opts.id, byProjectHash: opts.projectHash, patch });
                io.out.write(`updated ${result.touched} row(s)\n`);
                return 0;
            }
            case 'remove': {
                if (!opts.id && !opts.projectHash) throw new Error('workbench repo remove requires --id or --project-hash.');
                const result = workbenchRepoRemove({ byId: opts.id, byProjectHash: opts.projectHash });
                io.out.write(`removed ${result.removedCount} row(s)\n`);
                return 0;
            }
            default:
                throw new Error('usage: workbench repo add|list|update|remove [--root <path>] [--kind repository|standalone|documentation] [--read-only] [--id <id>] [--project-hash <hash>]');
        }
    } catch (error) {
        io.err.write(`workbench repo ${verb}: ${error.message}\n`);
        return 1;
    }
}

export const runWorkbenchRepoCommand = handleWorkbenchRepoCommand;

function parseOptions(args) {
    const opts = { root: null, kind: null, access: null, slug: null, port: null, id: null, projectHash: null, readOnly: false };
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--root') opts.root = args[++i];
        else if (a === '--kind') opts.kind = args[++i];
        else if (a === '--access') opts.access = args[++i];
        else if (a === '--slug') opts.slug = args[++i];
        else if (a === '--port') opts.port = args[++i];
        else if (a === '--id') opts.id = args[++i];
        else if (a === '--project-hash') opts.projectHash = args[++i];
        else if (a === '--read-only') opts.readOnly = true;
    }
    return opts;
}

function requireFlag(opts, key, usage) {
    if (!opts[key]) throw new Error(usage);
}

function renderRows(rows) {
    if (!rows.length) return '(no registered agents)';
    const header = ['id', 'kind', 'slug', 'root_kind', 'access', 'sandbox_id', 'endpoint'];
    const lines = [header.join('  ')];
    for (const row of rows) {
        lines.push([row.id, row.kind, row.agent_slug, row.root_kind, row.access, row.sandbox_id ?? '-', row.agent_card_url].join('  '));
    }
    return lines.join('\n');
}