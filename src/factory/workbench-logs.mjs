import { parseArgs } from 'node:util';
import { readRecentRunEvents } from './run-journal.mjs';

export function printWorkbenchLogs(args, write = console.log) {
    const { values: filters } = parseArgs({ args, options: {
        task: { type: 'string' },
        agent: { type: 'string' },
        run: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
    } });
    if (filters.help) {
        write('Usage: bahulam workbench logs [--run <id>] [--task <id>] [--agent <id>] [--json]');
        return;
    }
    const history = readRecentRunEvents();
    const taskIds = new Set([filters.task]);
    for (const row of history) {
        if (row.parentTaskId && taskIds.has(row.parentTaskId)) taskIds.add(row.taskId);
    }
    const rows = history.filter(row => (!filters.task || taskIds.has(row.taskId))
        && (!filters.run || row.runId === filters.run) && (!filters.agent || row.agentId === filters.agent));
    if (filters.json) {
        write(JSON.stringify(rows, null, 2));
        return;
    }
    if (!rows.length) write('No matching Workbench events in the recent journal.');
    for (const row of rows) {
        const details = [
            row.tool, row.reportedModel, row.targetWorkerId, row.reason, row.stepId, row.state,
            row.action && `${row.action} ${row.path}`,
            row.files?.map(file => file.path).join(', '),
            row.artifactId && `artifact=${row.artifactId}`,
        ].filter(Boolean).join(' · ');
        write(`${row.time}  ${row.agentId}  ${row.kind}${row.taskId ? `  ${row.taskId}` : ''}${details ? `  ${details}` : ''}`);
    }
}
