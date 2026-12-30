import { parseArgs } from 'node:util';
import { readWorkbenchRegistry, RemoteTriggerTool } from '../src/tools/remote-trigger.mjs';
import { PLUGIN_DRAFT_OPERATION } from '../src/plugins/orchestrator-package-drafts.mjs';

try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { instruction: { type: 'string' } } });
    if (positionals.length || !values.instruction?.trim()) {
        throw new Error('Usage: orchestrator-plugin-draft.mjs --instruction <request>');
    }
    const orchestrator = readWorkbenchRegistry().find(row => row.id === 'orchestrator' && row.workbench_mode === 'local');
    if (!orchestrator?.agent_card_url) throw new Error('Start a Local Workbench orchestrator first.');
    const output = await RemoteTriggerTool.call({
        endpoint: orchestrator.agent_card_url, task: values.instruction, protocol: 'a2a', operation: PLUGIN_DRAFT_OPERATION,
    });
    if (output.startsWith('A2A error:')) throw new Error(output);
    console.log(output);
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
