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

const ALLOWED_COMPILED_SCOPES = new Set(['project', 'plugin', 'workbench', 'tenant']);
const ALLOWED_COMPILED_ACCESS = new Set(['read-only', 'propose-only', 'governed-write']);
const ALLOWED_RUNTIME_CAPABILITIES = new Set(['streaming', 'a2a']);
const SAFE_SCOPE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

async function installedCatalog(approvedIds, { allowDeclaredPolicies = false } = {}) {
    const approved = new Set(approvedIds);
    const registry = new PluginRegistry().scan();
    const tools = [];
    const handlers = new Map();
    for (const manifest of registry.list()) {
        const provider = { id: manifest.metadata.name, version: manifest.metadata.version };
        for (const tool of manifest.config.tools || []) {
            const id = 'plugin.' + provider.id + '.' + tool.name;
            if (!approved.has(id) || !tool.tool) continue;
            if (!allowDeclaredPolicies && (manifest.config.policy?.operations?.length || manifest.config.policy?.egress || tool.permissions?.length)) {
                throw new Error(id + ' requires policy features unavailable in this isolated worker');
            }
            const pluginRoot = await fs.realpath(manifest._dir);
            const handler = await fs.realpath(path.resolve(pluginRoot, tool.tool));
            const implementation = relativeTo(pluginRoot, handler);
            const implementationHash = digest(await fs.readFile(handler));
            const permissions = allowDeclaredPolicies && Array.isArray(tool.permissions) ? tool.permissions : [];
            tools.push({ id, provider, implementation, implementationHash, inputSchema: tool.input_schema,
                permissions, enabled: true, allowed: true });
            handlers.set(id, { manifest, tool, handler, implementationHash });
        }
    }
    return { version: CATALOG_VERSION, tools, handlers };
}

/** Developer-only compilation. Approval is supplied explicitly by the local caller. */
export async function compileInstalledAgent({ source, cwd, approvedIds, dryRun = false, scope = null, allowDeclaredPolicies = false }) {
    const root = await fs.realpath(cwd);
    const filename = await fs.realpath(path.resolve(root, source));
    const logical = relativeTo(root, filename);
    const yaml = await fs.readFile(filename, 'utf8');
    const { definition } = parseDefinition({ filename: logical, yaml });
    const instructionPath = resolveInstructionPath(logical, definition.spec.instructions);
    const instruction = await fs.realpath(path.resolve(root, instructionPath));
    relativeTo(root, instruction);
    const catalog = await installedCatalog(approvedIds, { allowDeclaredPolicies });
    const resolvedScope = scope || { kind: 'project', id: projectHash(root) };
    const [result] = compileAgentDefinitions({
        sources: [{ filename: logical, yaml }],
        scope: resolvedScope,
        catalog,
        instructions: new Map([[instructionPath, await fs.readFile(instruction, 'utf8')]]),
    });
    const candidate = { agentId: result.id, definitionHash: result.definitionHash,
        definitionVersion: definition.metadata.version, json: result.json };
    return dryRun ? candidate : writeCompiledAgent({ cwd: resolvedScope.kind === 'project' ? root : null, candidate });
}

/**
 * Compile a PRD-122(e) AgentDefinition (`agents/*.yaml`) bundled inside an
 * installed Bahulam plugin. Resolves instructions strictly inside the plugin
 * root and pins tool handlers from the installed plugin catalog.
 */
export async function compilePluginAgent({ pluginName, agentFile = null, approvedIds, dryRun = false, allowDeclaredPolicies = false }) {
    if (typeof pluginName !== 'string' || !pluginName.trim()) {
        throw new Error('pluginName is required to compile a plugin agent');
    }
    const registry = new PluginRegistry().scan();
    const manifest = registry.list().find(item => item.metadata?.name === pluginName);
    if (!manifest?._dir) {
        throw new Error('Installed plugin not found: ' + pluginName);
    }
    const pluginRoot = await fs.realpath(manifest._dir);
    let source = agentFile;
    if (!source) {
        const agentsDir = path.join(pluginRoot, 'agents');
        const entries = (await fs.readdir(agentsDir).catch(() => []))
            .filter(name => /\.(ya?ml)$/i.test(name))
            .sort();
        if (entries.length === 0) throw new Error('No agents/*.yaml definitions found in plugin: ' + pluginName);
        if (entries.length > 1) {
            throw new Error(`Multiple agent definitions found in plugin '${pluginName}'; specify agentFile explicitly: ${entries.join(', ')}`);
        }
        source = path.join('agents', entries[0]);
    }
    return compileInstalledAgent({
        source,
        cwd: pluginRoot,
        approvedIds,
        dryRun,
        scope: { kind: 'plugin', id: pluginName },
        allowDeclaredPolicies,
    });
}

export async function writeCompiledAgent({ cwd = null, candidate }) {
    const spec = verifyAgentSpec(candidate.json);
    if (spec.metadata.id !== candidate.agentId
        || spec.definitionHash !== candidate.definitionHash
        || spec.metadata.version !== candidate.definitionVersion) {
        throw new Error('Compiled candidate does not match its project or definition identity');
    }
    let directory;
    let authored = null;
    if (spec.scope.kind === 'project') {
        if (!cwd) throw new Error('Project-scoped compiled agents require cwd');
        const root = await fs.realpath(cwd);
        if (spec.scope.id !== projectHash(root)) {
            throw new Error('Compiled candidate does not match its project or definition identity');
        }
        directory = path.join(bahulamHome(), 'factory', 'compiled', projectHash(root));
        authored = path.join(root, '.bahulam', 'agents');
    } else {
        if (!SAFE_SCOPE_ID_RE.test(spec.scope.id)) {
            throw new Error('Invalid compiled scope id: ' + spec.scope.id);
        }
        directory = path.join(bahulamHome(), 'factory', 'compiled', spec.scope.kind, spec.scope.id);
    }
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const generated = await fs.realpath(directory);
    if (authored) {
        const relative = path.relative(authored, generated);
        if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
            throw new Error('Compiled output must live outside the authored agent directory');
        }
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

export async function loadCompiledAgent({ artifact, json, approvedIds, cwd = process.cwd(), allowDeclaredPolicies = false, preflightTool = null }) {
    const spec = verifyAgentSpec(json ?? await fs.readFile(artifact, 'utf8'));
    const projectScopeMismatch = spec.scope.kind === 'project' && (!cwd || spec.scope.id !== projectHash(cwd));
    if (!ALLOWED_COMPILED_SCOPES.has(spec.scope.kind) || projectScopeMismatch
        || spec.execution.kind !== 'a2a' || spec.execution.root !== '.' || !ALLOWED_COMPILED_ACCESS.has(spec.execution.access)
        || spec.limits.timeout_seconds > 2147483
        || spec.delegation.allowed || spec.model.policy !== 'platform-default' || spec.model.route !== 'platform'
        || spec.runtime.capabilities.some(capability => !ALLOWED_RUNTIME_CAPABILITIES.has(capability))
        || !spec.tools.allow.length || !spec.tools.allow.every(id => id.startsWith('plugin.'))) {
        throw new Error('Compiled worker requires a matching scope, governed A2A execution, platform model policy and approved plugin tools');
    }
    const catalog = await installedCatalog(approvedIds, { allowDeclaredPolicies });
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
            tools: [...tools.keys()], readOnly: spec.execution.access === 'read-only', max_iterations: spec.limits.max_turns },
        executor: {
            listRunnables: () => [],
            listSkills: () => spec.skills,
            listPluginToolSchemas: () => [...tools.values()].map(tool => ({
                name: tool.name, description: tool.tool.description, input_schema: tool.pin.inputSchema,
            })),
            async execute(name, args, options = {}) {
                const tool = tools.get(name);
                if (!tool) return { success: false, output: 'Tool is outside the compiled allowlist: ' + name };
                if (!tool.validate(args)) return { success: false, output: 'Tool arguments do not match its compiled schema', _plugin: tool.pin.provider.id };
                if (typeof preflightTool === 'function') {
                    const gate = await preflightTool(tool.pin, args, options);
                    if (gate && gate.allowed === false) {
                        return { success: false, output: gate.reason || 'Tool execution denied by preflight policy', _plugin: tool.pin.provider.id, toolId: tool.pin.id };
                    }
                }
                tool.executor ||= (async () => {
                    if (digest(await fs.readFile(tool.handler)) !== tool.implementationHash) {
                        throw new Error('Plugin handler changed after worker startup: ' + tool.pin.id);
                    }
                    return createPluginToolExecutor({
                        ...tool.manifest, config: { ...tool.manifest.config, tools: [tool.tool] },
                    });
                })();
                const result = await (await tool.executor).execute(tool.tool.name, args, options);
                return { ...result, toolId: tool.pin.id };
            },
        },
    };
}
