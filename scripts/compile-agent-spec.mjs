import { parseArgs } from 'node:util';
import { compileInstalledAgent } from '../src/agents/agent-spec-local.mjs';

try {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: { 'approve-tool': { type: 'string', multiple: true }, 'agent-spec-id': { type: 'string' },
            'approve-source': { type: 'string' }, 'workbench-dir': { type: 'string' } },
    });
    if (positionals.length !== (values['agent-spec-id'] ? 0 : 1) || !values['approve-tool']?.length) {
        throw new Error('Usage: node scripts/compile-agent-spec.mjs <agent.yaml | --agent-spec-id id> --approve-tool <tool-id>');
    }
    console.log(JSON.stringify(await compileInstalledAgent({ source: positionals[0],
        cwd: process.cwd(), approvedIds: values['approve-tool'], agentId: values['agent-spec-id'],
        approvedSource: values['approve-source'], workbench: values['workbench-dir'] }), null, 2));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
