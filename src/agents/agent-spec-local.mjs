import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import Ajv from 'ajv';
import { bahulamHome, projectHash } from '../core/paths.mjs';
import { createPluginToolExecutor } from '../plugins/executor.mjs';
import { PluginRegistry } from '../plugins/registry.mjs';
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

async function installedCatalog(approvedIds) {
    const approved = new Set(approvedIds);
    const registry = new PluginRegistry().scan();
    const tools = [];
    const handlers = new Map();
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
            const implementationHash = digest(await fs.readFile(handler));
            tools.push({ id, provider, implementation, implementationHash, inputSchema: tool.input_schema,
                permissions: [], enabled: true, allowed: true });
            handlers.set(id, { manifest, tool, handler, implementationHash });
        }
    }
    return { version: CATALOG_VERSION, tools, handlers };
}

/** Developer-only compilation. Approval is supplied explicitly by the local caller. */
export async function compileInstalledAgent({ source, cwd, approvedIds, dryRun = false }) {
    const root = await fs.realpath(cwd);
    const filename = await fs.realpath(path.resolve(root, source));
    const logical = relativeTo(root, filename);
    const yaml = await fs.readFile(filename, 'utf8');
    const { definition } = parseDefinition({ filename: logical, yaml });
    const instructionPath = resolveInstructionPath(logical, definition.spec.instructions);
    const instruction = await fs.realpath(path.resolve(root, instructionPath));
    relativeTo(root, instruction);
    const catalog = await installedCatalog(approvedIds);
    const [result] = compileAgentDefinitions({
        sources: [{ filename: logical, yaml }],
        scope: { kind: 'project', id: projectHash(root) },
        catalog,
        instructions: new Map([[instructionPath, await fs.readFile(instruction, 'utf8')]]),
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

export async function loadCompiledAgent({ artifact, json, approvedIds, cwd }) {
    const spec = verifyAgentSpec(json ?? await fs.readFile(artifact, 'utf8'));
    if (spec.scope.kind !== 'project' || spec.scope.id !== projectHash(cwd)
        || spec.execution.kind !== 'a2a' || spec.execution.root !== '.' || spec.execution.access !== 'read-only'
        || spec.limits.timeout_seconds > 2147483
        || spec.delegation.allowed || spec.model.policy !== 'platform-default' || spec.model.route !== 'platform'
        || spec.runtime.capabilities.some(capability => capability !== 'streaming')
        || !spec.tools.allow.length || !spec.tools.allow.every(id => id.startsWith('plugin.'))) {
        throw new Error('Compiled worker requires a matching project, read-only local A2A, platform model policy and approved plugin tools');
    }
    const catalog = await installedCatalog(approvedIds);
    if (spec.catalogVersion !== catalog.version) throw new Error('Compiled tool catalog version differs from the local adapter');
    const tools = new Map();
    const validator = new Ajv({ strict: false, ownProperties: true });
    for (const pin of spec.tools.bindings) {
        const current = resolveToolBinding(pin.id, catalog.tools);
        if (current.schemaHash !== pin.schemaHash || current.provider.version !== pin.provider.version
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
        agent: { slug: spec.metadata.id, name: spec.metadata.name, role: spec.role, prompt: spec.prompt,
            tools: [...tools.keys()], readOnly: true, max_iterations: spec.limits.max_turns },
        executor: {
            listRunnables: () => [],
            listPluginToolSchemas: () => [...tools.values()].map(tool => ({
                name: tool.name, description: tool.tool.description, input_schema: tool.pin.inputSchema,
            })),
            async execute(name, args) {
                const tool = tools.get(name);
                if (!tool) return { success: false, output: 'Tool is outside the compiled allowlist: ' + name };
                if (!tool.validate(args)) return { success: false, output: 'Tool arguments do not match its compiled schema', _plugin: tool.pin.provider.id };
                tool.executor ||= (async () => {
                    if (digest(await fs.readFile(tool.handler)) !== tool.implementationHash) {
                        throw new Error('Plugin handler changed after worker startup: ' + tool.pin.id);
                    }
                    return createPluginToolExecutor({
                        ...tool.manifest, config: { ...tool.manifest.config, tools: [tool.tool] },
                    });
                })();
                const result = await (await tool.executor).execute(tool.tool.name, args);
                return { ...result, toolId: tool.pin.id };
            },
        },
    };
}
