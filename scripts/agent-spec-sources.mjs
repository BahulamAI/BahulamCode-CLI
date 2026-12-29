import path from 'node:path';
import { parseArgs } from 'node:util';
import { discoverAgentSources, previewLegacyMigration, stageLegacyMigration } from '../src/agents/agent-spec-sources.mjs';

try {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'discover') {
        const { values } = parseArgs({ args, options: { project: { type: 'string' }, workbench: { type: 'string' } } });
        console.log(JSON.stringify(await discoverAgentSources({ project: path.resolve(values.project || '.'), workbench: values.workbench }), null, 2));
    } else if (command === 'migrate') {
        const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
            scope: { type: 'string', default: 'project' }, tool: { type: 'string', multiple: true },
            'timeout-seconds': { type: 'string' }, 'max-turns': { type: 'string' },
            access: { type: 'string' }, execution: { type: 'string', default: 'a2a' },
            'omit-field': { type: 'string', multiple: true }, write: { type: 'boolean' },
        } });
        if (positionals.length !== 1 || !['project', 'global', 'workbench'].includes(values.scope)
            || !values.access || !values['timeout-seconds']) {
            throw new Error('Provide one legacy file, --access, --timeout-seconds, and --max-turns if the legacy profile has no limit.');
        }
        const toolMap = new Map();
        for (const pair of values.tool || []) {
            const split = pair.indexOf('=');
            if (split < 1 || toolMap.has(pair.slice(0, split))) throw new Error('Expected a unique --tool legacy-name=namespaced-id mapping.');
            toolMap.set(pair.slice(0, split), pair.slice(split + 1));
        }
        const preview = await previewLegacyMigration({ source: path.resolve(positionals[0]), scope: values.scope, toolMap,
            timeout: Number(values['timeout-seconds']), maxTurns: Number(values['max-turns']), access: values.access, execution: values.execution });
        console.log(JSON.stringify({ ...preview, ...(values.write ? { stagedAt: await stageLegacyMigration(preview, undefined, values['omit-field']) } : {}) }, null, 2));
    } else throw new Error('Usage: node scripts/agent-spec-sources.mjs discover|migrate [options]');
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
