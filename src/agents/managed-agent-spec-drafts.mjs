import { LocalAgent } from '../core/local-agent.mjs';
import { parseDefinition, verifyAgentSpec } from './agent-spec-compiler.mjs';
import { compileInstalledAgent, loadCompiledAgent } from './agent-spec-local.mjs';

const LIMIT = 24000;
const TOOL = 'stage_agent_spec';

export async function compileManagedDraft(cwd, definition, instructions) {
    if (typeof definition !== 'string' || typeof instructions !== 'string'
        || definition.length > LIMIT || instructions.length > LIMIT) {
        throw new Error('Expected a bounded YAML definition and Markdown instructions.');
    }
    const { definition: source } = parseDefinition({ filename: 'draft/worker.yaml', yaml: definition });
    const candidate = await compileInstalledAgent({
        cwd, draft: { definition, instructions }, approvedIds: source.spec.tools.allow, dryRun: true,
    });
    const spec = verifyAgentSpec(candidate.json);
    await loadCompiledAgent({ json: candidate.json, approvedIds: spec.tools.allow, cwd });
    return {
        candidate, spec, pin: {
            definition_id: spec.metadata.id, definition_version: spec.metadata.version,
            definition_hash: spec.definitionHash, effective_tools: spec.tools.allow,
        },
    };
}

/** The authoring turn has exactly one tool. Its submit callback can only stage. */
export async function createAgentSpecDrafter({ instruction, target, modelOptions, signal, submit }) {
    let proposal;
    let toolFailure;
    const current = target.compiled_worker;
    const agent = new LocalAgent({
        ...modelOptions, cwd: target.project_root, maxTurns: 4, directMaxOutputTokens: 4096,
        toolAllowlist: new Set(), exactToolAllowlist: true,
        systemPromptOverride: [
            'Draft one Bahulam AgentDefinition YAML and its Markdown instructions for operator review.',
            'Call stage_agent_spec with both texts. Do not create any executable source.',
            'Use apiVersion agents.bahulam.ai/v1, kind Agent, spec.instructions ./worker.md,',
            'Use metadata with id, version and name. Nest role, instructions, model, tools, execution, limits, and runtime under spec.',
            'Use model: {policy: platform-default, route: platform}, tools: {allow: [builtin.read_file]},',
            'execution: {kind: a2a, root: ".", access: read-only}, limits: {max_turns: 4, timeout_seconds: 60},',
            'and runtime: {capabilities: [streaming]} as a minimal example. Apply the user’s requested configuration.',
            'The definition argument is a YAML string. Instructions is a separate Markdown string. Use the tool directly.',
            current
                ? 'Keep agent ID ' + current.definition_id + ' and increase version past ' + current.definition_version + '.'
                : 'Use a project-qualified agent ID and version 1 for a new compiled definition.',
        ].join(' '),
        extraToolSchemas: [{
            name: TOOL, description: 'Compile and stage one AgentSpec draft for the assigned repository.',
            input_schema: {
                type: 'object', required: ['definition', 'instructions'], additionalProperties: false,
                properties: {
                    definition: { type: 'string', maxLength: LIMIT },
                    instructions: { type: 'string', maxLength: LIMIT },
                },
            },
        }],
        toolExecutor: {
            async execute(name, args) {
                if (name !== TOOL) return { success: false, output: 'Only AgentSpec draft staging is available.' };
                if (proposal) return { success: false, output: 'A proposal is already staged for this authoring task.' };
                const { pin, spec } = await compileManagedDraft(target.project_root, args?.definition, args?.instructions);
                if (target.access === 'read-only' && spec.execution.access === 'read-write') {
                    throw new Error('The draft cannot widen the registered root access.');
                }
                signal.throwIfAborted();
                proposal = await submit({
                    root_id: target.id, definition: args.definition, instructions: args.instructions, agent_spec: pin,
                });
                return { success: true, output: { proposalId: proposal.proposal_id, definitionHash: pin.definition_hash } };
            },
        },
    });
    const cancel = () => agent.cancel();
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    let failure;
    try {
        for await (const event of agent.execute(instruction)) {
            signal.throwIfAborted();
            if (proposal) return proposal;
            if (event.type === 'tool_done' && event.data?.success === false) toolFailure = event.data.output;
            if (event.type === 'error') failure = event.data.message;
        }
        throw new Error(toolFailure || failure || 'The orchestrator did not stage a valid AgentSpec draft.');
    } finally {
        signal.removeEventListener('abort', cancel);
    }
}
