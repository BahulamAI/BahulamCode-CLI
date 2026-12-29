import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import Ajv from 'ajv';
import { bahulamHome, projectHash } from '../core/paths.mjs';
import { createPluginToolExecutor } from '../plugins/executor.mjs';
import { approvedInstallDigest } from '../plugins/installation-approvals.mjs';
import { PluginRegistry } from '../plugins/registry.mjs';
import { localToolProviders } from './agent-spec-tool-providers.mjs';
import {
    compileAgentDefinitions, parseDefinition, resolveInstructionPath, resolveToolBinding, verifyAgentSpec,
} from './agent-spec-compiler.mjs';

const CATALOG_VERSION = 'installed-plugin-tools/v1';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function relativeTo(root, filename) {
    const relative = path.relative(root, filename);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('Expected a file inside ' + root);
    }
    return relative.split(path.sep).join('/');
}

async function installedCatalog(approvedIds, cwd, requested) {
    approvedIds = [...new Set(approvedIds)].filter(id => requested.includes(id));
    const approved = new Set(approvedIds);
    const registry = new PluginRegistry().scan();
    const { tools, handlers } = await localToolProviders(approvedIds, cwd);
    for (const manifest of registry.list()) {
        const provider = { id: manifest.metadata.name, version: manifest.metadata.version };
        for (const tool of manifest.config.tools || []) {
            const id = 'plugin.' + provider.id + '.' + tool.name;
            if (!approved.has(id) || !tool.tool) continue;
            if (manifest.config.policy?.operations?.length || manifest.config.policy?.egress || tool.permissions?.length) {
                throw new Error(id + ' requires policy features unavailable in this isolated worker');
            }
            const pluginRoot = await fs.realpath(manifest._dir);
            const handler = await fs.realpath(path.resolve(pluginRoot, tool.tool));
            const implementation = relativeTo(pluginRoot, handler);
            const handlerHash = digest(await fs.readFile(handler));
            const packageHash = await approvedInstallDigest(pluginRoot, manifest.metadata);
            const implementationHash = packageHash ? digest(JSON.stringify([handlerHash, packageHash])) : handlerHash;
            tools.push({ id, provider, implementation, implementationHash, inputSchema: tool.input_schema,
                permissions: [], enabled: true, allowed: true });
            handlers.set(id, { manifest, tool, handler, handlerHash, pluginRoot, packageHash });
        }
    }
    return { version: requested.some(id => !id.startsWith('plugin.')) ? 'compiled-local-tools/v1' : CATALOG_VERSION, tools, handlers };
}

/** Developer-only compilation. Approval is supplied explicitly by the local caller. */
export async function compileInstalledAgent({ source, cwd, approvedIds, dryRun = false, scopeKind = 'project', agentId, approvedSource, workbench }) {
    const root = await fs.realpath(cwd);
    if (agentId && (source || scopeKind !== 'project')) throw new Error('Select a project agent by source or resolved ID, not both');
    if (!agentId && (approvedSource || workbench)) throw new Error('Source approval and Workbench discovery require a resolved agent ID');
    const selected = agentId && await (await import('./agent-spec-sources.mjs')).selectProjectAgent({
        project: root, agentId, approvedSource, workbench,
    });
    const filename = await fs.realpath(path.resolve(root, selected?.source || source));
    const staged = selected?.stage;
    const logical = staged ? 'migration/' + agentId + '/' + relativeTo(staged, filename) : relativeTo(root, filename);
    const yaml = staged ? selected.yamlText : await fs.readFile(filename, 'utf8');
    const { definition } = parseDefinition({ filename: logical, yaml });
    if (agentId && definition.metadata.id !== agentId) throw new Error('Selected definition identity changed');
    const instructionPath = resolveInstructionPath(logical, definition.spec.instructions);
    let instructionText = selected?.instructionText;
    if (!staged) {
        const instruction = await fs.realpath(path.resolve(root, instructionPath));
        relativeTo(root, instruction);
        instructionText = await fs.readFile(instruction, 'utf8');
    }
    if (definition.spec.execution.access !== 'read-write' && definition.spec.tools.allow.includes('builtin.write_file')) {
        throw new Error('builtin.write_file requires a read-write execution scope');
    }
    const catalog = await installedCatalog(approvedIds, root, definition.spec.tools.allow);
    const [result] = compileAgentDefinitions({
        sources: [{ filename: logical, yaml }],
        scope: { kind: scopeKind, id: projectHash(root) },
        catalog,
        instructions: new Map([[instructionPath, instructionText]]),
    });
    const candidate = { agentId: result.id, definitionHash: result.definitionHash,
        definitionVersion: definition.metadata.version, json: result.json };
    return dryRun ? candidate : writeCompiledAgent({ cwd: root, candidate });
}

export async function writeCompiledAgent({ cwd, candidate }) {
    const root = await fs.realpath(cwd);
    const spec = verifyAgentSpec(candidate.json);
    if (spec.scope.id !== projectHash(root) || spec.metadata.id !== candidate.agentId
        || spec.definitionHash !== candidate.definitionHash || spec.metadata.version !== candidate.definitionVersion) {
        throw new Error('Compiled candidate does not match its project or definition identity');
    }
    const directory = path.join(bahulamHome(), 'factory', 'compiled', projectHash(root));
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const generated = await fs.realpath(directory);
    const authored = path.join(root, '.bahulam', 'agents');
    const relative = path.relative(authored, generated);
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
        throw new Error('Compiled output must live outside the authored agent directory');
    }
    const artifact = path.join(generated, candidate.agentId + '-' + candidate.definitionHash + '.json');
    const receipt = { artifact, agentId: candidate.agentId, definitionHash: candidate.definitionHash,
        definitionVersion: candidate.definitionVersion };
    const existing = await fs.readFile(artifact, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (existing !== null) {
        if (existing !== candidate.json) throw new Error('Existing compiled artifact has conflicting contents: ' + artifact);
        return receipt;
    }
    const temporary = artifact + '.' + randomUUID() + '.tmp';
    await fs.writeFile(temporary, candidate.json, { flag: 'wx', mode: 0o600 });
    try {
        await fs.rename(temporary, artifact);
    } finally {
        await fs.rm(temporary, { force: true });
    }
    return receipt;
}

export async function loadCompiledAgent({ artifact, json, approvedIds, cwd, inProcess = false }) {
    const spec = verifyAgentSpec(json ?? await fs.readFile(artifact, 'utf8'));
    const orchestrator = spec.scope.kind === 'workbench';
    if ((!orchestrator && spec.scope.kind !== 'project') || spec.scope.id !== projectHash(cwd)
        || (inProcess ? orchestrator || !['local', 'plugin'].includes(spec.execution.kind)
            : spec.execution.kind !== 'a2a' || spec.execution.access !== 'read-only')
        || spec.execution.root !== '.'
        || (spec.tools.allow.includes('builtin.write_file') && spec.execution.access !== 'read-write')
        || (orchestrator && spec.execution.access !== 'read-only')
        || spec.limits.timeout_seconds > 2147483
        || spec.model.policy !== 'platform-default' || spec.model.route !== 'platform'
        || spec.runtime.capabilities.some(capability => capability !== 'streaming')
        || (orchestrator
            ? projectHash(cwd) !== projectHash(bahulamHome()) || spec.metadata.id !== 'workbench.orchestrator'
                || spec.role !== 'orchestrator' || !spec.delegation.allowed || spec.tools.allow.length > 0
            : spec.delegation.allowed || (!inProcess && !spec.tools.allow.length))) {
        throw new Error(orchestrator
            ? 'The compiled orchestrator requires Workbench scope, read-only access, delegation and no tools.'
            : 'Compiled profile is incompatible with this runtime, project, or tool policy.');
    }
    const catalog = await installedCatalog(approvedIds, cwd, spec.tools.allow);
    if (spec.catalogVersion !== catalog.version) throw new Error('Compiled tool catalog version differs from the local adapter');
    const tools = new Map();
    const validator = new Ajv({ strict: false, ownProperties: true });
    for (const pin of spec.tools.bindings) {
        const current = resolveToolBinding(pin.id, catalog.tools);
        if (current.schemaHash !== pin.schemaHash || current.provider.id !== pin.provider.id || current.provider.version !== pin.provider.version
            || current.implementationHash !== pin.implementationHash || current.implementation !== pin.implementation) {
            throw new Error('Installed tool differs from compiled binding: ' + pin.id);
        }
        const handler = catalog.handlers.get(pin.id);
        const name = pin.id.replaceAll('.', '__');
        if (name.length > 64 || tools.has(name)) throw new Error('Invalid or overlapping model tool name: ' + name);
        tools.set(name, { ...handler, name, pin, validate: validator.compile(pin.inputSchema) });
    }
    return {
        spec,
        orchestrator,
        agent: { slug: spec.metadata.id, name: spec.metadata.name, role: spec.role, prompt: spec.prompt,
            tools: [...tools.keys()], readOnly: spec.execution.access === 'read-only', max_iterations: spec.limits.max_turns },
        executor: {
            listRunnables: () => [],
            listPluginToolSchemas: () => [...tools.values()].map(tool => ({
                name: tool.name, description: tool.tool.description, input_schema: tool.pin.inputSchema,
            })),
            async execute(name, args) {
                const tool = tools.get(name);
                if (!tool) return { success: false, output: 'Tool is outside the compiled allowlist: ' + name };
                if (!tool.validate(args)) return { success: false, output: 'Tool arguments do not match its compiled schema', _plugin: tool.pin.provider.id };
                const evidence = { toolId: tool.pin.id, toolProvider: tool.pin.provider.id,
                    toolProviderVersion: tool.pin.provider.version, toolSchemaHash: tool.pin.schemaHash };
                if (tool.execute) {
                    try { return { ...await tool.execute(args, tool.pin), ...evidence }; }
                    catch (error) { return { success: false, output: error.message, ...evidence }; }
                }
                try {
                    if (digest(await fs.readFile(tool.handler)) !== tool.handlerHash
                        || (tool.packageHash && await approvedInstallDigest(tool.pluginRoot, tool.manifest.metadata) !== tool.packageHash)) {
                        throw new Error('Plugin files changed after startup: ' + tool.pin.id);
                    }
                } catch (error) { return { success: false, output: error.message, ...evidence }; }
                tool.executor ||= createPluginToolExecutor({
                    ...tool.manifest, config: { ...tool.manifest.config, tools: [tool.tool] },
                });
                const result = await (await tool.executor).execute(tool.tool.name, args);
                return { ...result, ...evidence };
            },
        },
    };
}
