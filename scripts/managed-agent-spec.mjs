import { parseArgs } from 'node:util';
import { realpath } from 'node:fs/promises';
import {
    approveManagedAgentSpec, createManagedDispatch, getManagedAgentSpec, syncWorkbenchRoots,
} from '../src/a2a/control-plane-client.mjs';
import { sameAgentSpec } from '../src/a2a/managed-runtime.mjs';
import { compileManagedDraft } from '../src/agents/managed-agent-spec-drafts.mjs';
import { writeCompiledAgent } from '../src/agents/agent-spec-local.mjs';
import { loadAgentRegistry, writeAgentRegistry } from '../src/sandbox/registry.mjs';
import { RemoteTriggerTool } from '../src/tools/remote-trigger.mjs';

try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
        instruction: { type: 'string' }, sha256: { type: 'string' },
    } });
    const [action, id] = positionals;
    if (positionals.length !== 2 || !['draft', 'review', 'approve', 'prepare'].includes(action)) {
        throw new Error('Usage: managed-agent-spec.mjs draft <root-id> --instruction <text> | review <proposal-id> | approve <proposal-id> --sha256 <hash> | prepare <proposal-id>');
    }

    let result;
    if (action === 'draft') {
        if (!values.instruction?.trim()) throw new Error('Supply the draft request with --instruction.');
        const operation = 'agent-spec-draft';
        const orchestrator = loadAgentRegistry().agents.find(row => row.id === 'orchestrator' && row.workbench_mode === 'managed');
        if (!orchestrator) throw new Error('Sync and start a managed orchestrator first.');
        const dispatchRef = await createManagedDispatch({
            agentId: orchestrator.id, workerId: id, instruction: values.instruction, operation,
        });
        result = await RemoteTriggerTool.call({
            endpoint: orchestrator.agent_card_url, task: values.instruction, delegateTo: id, protocol: 'a2a', operation, dispatchRef,
        });
        if (result.startsWith('A2A error:')) throw new Error(result);
        console.log(result);
    } else {
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)) throw new Error('Supply a proposal UUID.');
        const proposal = await getManagedAgentSpec(id);
        if (action === 'review') result = proposal;
        else {
            const registry = loadAgentRegistry();
            const row = registry.agents.find(entry => entry.id === proposal.draft.root_id && entry.kind === 'repository');
            if (!row || row.workbench_mode !== 'managed') throw new Error('Use the managed Workbench profile that owns this proposal.');
            const cwd = await realpath(row.project_root);
            const { candidate, spec, pin } = await compileManagedDraft(cwd, proposal.draft.definition, proposal.draft.instructions);
            if (!sameAgentSpec(pin, proposal.draft.agent_spec)) throw new Error('Draft no longer compiles to the reviewed pin.');
            if (row.access === 'read-only' && spec.execution.access === 'read-write') {
                throw new Error('The draft exceeds the registered root access.');
            }
            if (action === 'approve') {
                if (values.sha256 !== pin.definition_hash) throw new Error('Provide the exact reviewed hash with --sha256.');
                result = await approveManagedAgentSpec(id, values.sha256);
            } else {
                if (!proposal.audit.some(event => event.kind === 'approved')) throw new Error('The owner must approve this proposal first.');
                try {
                    const response = await fetch(row.agent_card_url, { redirect: 'error', signal: AbortSignal.timeout(1000) });
                    if (response.ok) throw new Error('Stop the target worker before preparing its approved replacement.');
                } catch (error) {
                    if (error.cause?.code !== 'ECONNREFUSED') throw error;
                }
                const artifact = await writeCompiledAgent({ cwd, candidate });
                row.compiled_worker = { artifact: artifact.artifact, ...pin };
                delete row.managed;
                delete row.process_instance_id;
                await syncWorkbenchRoots(registry);
                writeAgentRegistry(registry);
                result = { artifact: artifact.artifact, root: cwd, port: Number(new URL(row.agent_card_url).port),
                    effectiveTools: pin.effective_tools, definitionHash: pin.definition_hash };
            }
        }
        console.log(JSON.stringify(result, null, 2));
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
