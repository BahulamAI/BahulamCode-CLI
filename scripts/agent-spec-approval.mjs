import { parseArgs } from 'node:util';
import { approvePluginInstall, auditPluginInstall, proposePluginInstall } from '../src/plugins/installation-approvals.mjs';
import { approveAgentSpec, auditAgentApprovals, proposeAgentSpec } from '../src/agents/agent-spec-approvals.mjs';

try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
        root: { type: 'string' }, tool: { type: 'string', multiple: true }, 'agent-id': { type: 'string' },
        'approved-source': { type: 'string' },
    } });
    const [verb, target] = positionals;
    const cwd = values.root || process.cwd();
    let result;
    if (verb === 'propose' && positionals.length === (values['agent-id'] ? 1 : 2)) {
        result = await proposeAgentSpec({ cwd, source: target, agentId: values['agent-id'],
            approvedSource: values['approved-source'], toolIds: values.tool || [] });
    } else if (verb === 'approve' && positionals.length === 2 && !values.tool && !values['agent-id'] && !values['approved-source']) {
        result = await approveAgentSpec({ cwd, hash: target });
    } else if (verb === 'audit' && positionals.length === 1 && Object.keys(values).every(key => key === 'root')) {
        result = await auditAgentApprovals(cwd);
    } else if (positionals.length === 2 && !Object.keys(values).length && verb === 'propose-plugin') {
        result = await proposePluginInstall(target);
    } else if (positionals.length === 2 && !Object.keys(values).length && verb === 'audit-plugin') {
        result = await auditPluginInstall(target);
    } else if (positionals.length === 2 && !Object.keys(values).length && verb === 'approve-plugin') {
        result = await approvePluginInstall(target);
    } else {
        throw new Error('Usage: agent-spec-approval.mjs propose <file> [--root <repo>] [--tool <id>] | approve <hash> [--root <repo>] | audit [--root <repo>] | propose-plugin <directory> | approve-plugin <hash> | audit-plugin <hash>');
    }
    console.log(JSON.stringify(result, null, 2));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}

