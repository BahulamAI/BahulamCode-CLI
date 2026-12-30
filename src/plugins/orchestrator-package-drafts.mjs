import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Ajv from 'ajv';
import { LocalAgent } from '../core/local-agent.mjs';
import { proposePluginInstall } from './installation-approvals.mjs';

export const PLUGIN_DRAFT_OPERATION = 'plugin-package-draft';
const TOOL = 'stage_plugin_package';
const run = promisify(execFile);
const properties = {
    name: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,63}$' },
    version: { type: 'string', pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+$' },
    tool: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' },
    description: { type: 'string', minLength: 8, maxLength: 400 },
    parameters: { type: 'object' },
    source: { type: 'string', minLength: 1, maxLength: 12000 },
};
const inputSchema = { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
const ajv = new Ajv({ strict: false, ownProperties: true });
const validateDraft = ajv.compile(inputSchema);

export async function stageOrchestratorPackage(input, { taskId, signal }) {
    if (!taskId || !signal) throw new Error('Plugin drafting requires an active orchestrator task.');
    if (!validateDraft(input) || input.parameters.type !== 'object'
        || Buffer.byteLength(JSON.stringify(input.parameters)) > 8192) {
        throw new Error('Provide one plugin tool with a bounded object schema and JavaScript module.');
    }
    ajv.compile(input.parameters);
    const temporary = await fs.mkdtemp(path.join(tmpdir(), 'bahulam-plugin-draft-'));
    try {
        const file = path.join(temporary, 'tool.mjs');
        const manifest = {
            apiVersion: 'bahulam.plugin/1', kind: 'Plugin',
            metadata: { name: input.name, version: input.version, description: input.description },
            config: { tools: [{
                name: input.tool, description: input.description, tool: './tool.mjs', parameters: input.parameters,
            }] },
        };
        await fs.writeFile(file, input.source, { flag: 'wx', mode: 0o600 });
        // Syntax checking parses the handler and does not import or execute it.
        await run(process.execPath, ['--check', file], { signal, timeout: 5000, windowsHide: true, env: {} });
        await fs.writeFile(path.join(temporary, 'plugin.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
        signal.throwIfAborted();
        return await proposePluginInstall(temporary, { authoring: { agentId: 'orchestrator', taskId } });
    } finally {
        await fs.rm(temporary, { recursive: true, force: true });
    }
}

export async function authorPluginPackage({ instruction, modelOptions, signal, taskId, cwd }) {
    let proposal;
    let failure;
    const agent = new LocalAgent({
        ...modelOptions, cwd, maxTurns: 4, directMaxOutputTokens: 4096,
        toolAllowlist: new Set(), exactToolAllowlist: true,
        systemPromptOverride: [
            'Author a review-only Bahulam plugin package with one small pure tool.',
            'Call stage_plugin_package with name, version, tool, description, parameters, and source.',
            'Use an object JSON Schema for parameters. Source is an ES module with an exported',
            'async function call(input) returning {success: true, output: result}.',
            'Use no dependencies, network, filesystem, process access, or secrets.',
        ].join(' '),
        extraToolSchemas: [{ name: TOOL, description: 'Validate and stage a plugin package for operator review.', input_schema: inputSchema }],
        toolExecutor: {
            async execute(name, args) {
                if (name !== TOOL || proposal) return { success: false, output: 'Only one plugin proposal may be staged.' };
                proposal = await stageOrchestratorPackage(args, { taskId, signal });
                return { success: true, output: proposal };
            },
        },
    });
    const cancel = () => agent.cancel();
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    try {
        for await (const event of agent.execute(instruction)) {
            signal.throwIfAborted();
            if (proposal) return proposal;
            if (event.type === 'tool_done' && event.data?.success === false) failure = event.data.output;
        }
        throw new Error(failure || 'The orchestrator did not stage a valid plugin package.');
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}
