import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWorkspace } from './start-workspace.mjs';
import { sendTask } from './send.mjs';

const PREFIX = 'plugin.postgres-supabase-migration.';
const RUN_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export async function completeMigration({ runId, runsDirectory, workspaceFile }) {
    if (!RUN_ID.test(runId)) throw new Error('Provide the prepared migration run UUID.');
    if (!runsDirectory || !path.isAbsolute(runsDirectory)) throw new Error('Set an absolute BAHULAM_MIGRATION_RUNS directory.');
    const config = await readWorkspace(workspaceFile);
    const roles = ['table-migrator', 'migration-verifier', 'doc-writer'];
    const routes = roles.map(role => {
        const row = config.agents.find(agent => agent.id === PREFIX + role);
        if (!row) throw new Error('Workspace is missing ' + role + '.');
        return 'http://127.0.0.1:' + row.port;
    });
    const directory = path.join(runsDirectory, runId);
    async function receipt(name) {
        try { return JSON.parse(await fs.readFile(path.join(directory, name + '.json'), 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }

    const prepared = await receipt('prepared');
    if (!prepared) throw new Error('No prepared archive exists for run ' + runId + '.');
    const [migrator, verifier, writer] = routes;
    let restored = await receipt('restore-completed');
    if (!restored) {
        const response = await sendTask(migrator, 'Restore ' + runId + ' for table ' + prepared.table
            + ' using prepared archive SHA-256 ' + prepared.archiveHash
            + '. Call restore_table with this run ID. The tool checks the archive and operator approval before restoring to the configured target. '
            + 'Report the tool result and do not prepare a new archive.');
        restored = await receipt('restore-completed');
        if (!restored) throw new Error('Restore did not complete for run ' + runId + '. ' + response);
    }
    if (restored.archiveHash !== prepared.archiveHash || restored.table !== prepared.table) {
        throw new Error('Restore receipt differs from the prepared archive.');
    }

    let verificationError;
    let verification;
    try {
        const response = await sendTask(verifier, 'Verify ' + runId);
        verification = await receipt('verification');
        if (!verification) throw new Error('Verification did not record a result. ' + response);
        if (verification.archiveHash !== prepared.archiveHash || verification.table !== prepared.table) {
            throw new Error('Verification receipt differs from the restored archive.');
        }
    } catch (error) { verificationError = error; }

    await sendTask(writer, 'Summarize ' + runId);
    const summary = path.join(directory, 'summary.md');
    const report = await fs.readFile(summary, 'utf8');
    if (!report.includes('- Run ' + runId + '\n') || !report.includes('restore-completed')
        || (verification && !report.includes('Rows match ' + (verification.matched ? 'yes' : 'no')))) {
        throw new Error('The doc writer did not produce the expected summary for run ' + runId + '.');
    }
    if (verificationError) throw new Error(verificationError.message + ' Restore summary saved at ' + summary);
    return { runId, table: restored.table, sourceRows: verification.sourceRows,
        targetRows: verification.targetRows, matched: verification.matched, summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const result = await completeMigration({
            runId: process.argv[2], runsDirectory: process.env.BAHULAM_MIGRATION_RUNS,
            workspaceFile: process.argv[3] || new URL('./workspace.yaml', import.meta.url),
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.matched) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
