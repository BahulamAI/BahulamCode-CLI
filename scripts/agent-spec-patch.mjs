import { parseArgs } from 'node:util';
import { approveManagedPatch, getManagedPatch } from '../src/a2a/control-plane-client.mjs';
import { approveRepositoryPatch, checkedManagedPatch, inspectRepositoryPatch } from '../src/agents/agent-spec-patches.mjs';

try {
    const { values, positionals: [verb, id, ...rest] } = parseArgs({
        allowPositionals: true, options: { root: { type: 'string' }, sha256: { type: 'string' } },
    });
    if (!id || rest.length || (verb === 'review' ? values.sha256 : !['approve', 'apply'].includes(verb) || !values.sha256)) {
        throw new Error('Usage: agent-spec-patch.mjs review <id> [--root <repo>] | approve <id> --sha256 <reviewed hash> [--root <repo>] | apply <managed-id> --sha256 <reviewed hash> [--root <repo>]');
    }
    const cwd = values.root || process.cwd();
    let result;
    if (verb === 'apply') {
        result = await approveRepositoryPatch(cwd, id, values.sha256, { getApproval: getManagedPatch });
    } else {
        const proposal = await inspectRepositoryPatch(cwd, id);
        if (verb === 'review') {
            result = proposal.managed ? { ...proposal, controlPlane: checkedManagedPatch(proposal, await getManagedPatch(id)) } : proposal;
        } else if (proposal.managed) {
            if (values.sha256 !== proposal.patchHash) throw new Error('Supply the exact reviewed patch SHA-256');
            checkedManagedPatch(proposal, await getManagedPatch(id));
            result = checkedManagedPatch(proposal, await approveManagedPatch(id, values.sha256));
        } else result = await approveRepositoryPatch(cwd, id, values.sha256);
    }
    console.log(JSON.stringify(result, null, 2));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
