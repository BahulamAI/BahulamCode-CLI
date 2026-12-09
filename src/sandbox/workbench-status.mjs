import { workbenchStatus } from './workbench-commands.mjs';

/**
 * `workbench status` command handler (AC-17). Consumed by the cli-loop
 * shard's verb dispatch (`workbenchStatusVerb` →
 * `handleWorkbenchStatusCommand(argv, io)`). Reports B.health_last_verified
 * per row; exits non-zero when any agent probe fails (AC-17: a stopped
 * agent fails clearly).
 */

export async function handleWorkbenchStatusCommand(argv, io = { out: process.stdout, err: process.stderr }) {
    try {
        const status = await workbenchStatus({});
        io.out.write(`${renderStatus(status)}\n`);
        return status.healthy === status.total ? 0 : 1;
    } catch (error) {
        io.err.write(`workbench status: ${error.message}\n`);
        return 1;
    }
}

export const runWorkbenchStatusCommand = handleWorkbenchStatusCommand;

function renderStatus(status) {
    const lines = [`workbench status — agents ${status.healthy}/${status.total} healthy (schema ${status.schema})`];
    for (const row of status.rows) {
        const health = row.health_last_verified ? 'verified ' + row.health_last_verified : 'never';
        const state = row.healthy ? 'healthy' : `down${row.probeError ? ` (${row.probeError})` : ''}`;
        lines.push(`  ${row.id}  kind=${row.kind}  root_kind=${row.root_kind ?? '-'}  access=${row.access ?? '-'}  sandbox_id=${row.sandbox_id ?? '-'}  health=${state}  ${health}`);
    }
    return lines.join('\n');
}