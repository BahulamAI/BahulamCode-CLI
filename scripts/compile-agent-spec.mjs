import { parseArgs } from 'node:util';
import { compileInstalledAgent } from '../src/agents/agent-spec-local.mjs';

try {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: { 'approve-tool': { type: 'string', multiple: true } },
    });
    if (positionals.length !== 1 || !values['approve-tool']?.length) {
        throw new Error('Usage: node scripts/compile-agent-spec.mjs <agent.yaml> --approve-tool <tool-id>');
    }
    console.log(JSON.stringify(await compileInstalledAgent({ source: positionals[0],
        cwd: process.cwd(), approvedIds: values['approve-tool'] }), null, 2));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
