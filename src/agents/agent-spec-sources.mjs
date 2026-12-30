import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { dump, JSON_SCHEMA, load } from 'js-yaml';
import { bahulamHome } from '../core/paths.mjs';
import { PluginRegistry } from '../plugins/registry.mjs';
import { parseAgentDefinition } from './parser.mjs';
import { parseDefinition, resolveInstructionPath } from './agent-spec-compiler.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const rank = { plugin: 0, global: 1, workbench: 2, project: 3 };
const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const slug = value => String(value).trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, '-');
const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function readLegacy(text, ext) {
    if (ext === '.yaml' || ext === '.yml') return { agent: parseAgentDefinition(text, ext) };
    const header = ext === '.md' ? frontmatter.exec(text) : null;
    const raw = ext === '.md'
        ? { ...load(header?.[1] || '', { schema: JSON_SCHEMA }), prompt: header ? text.slice(header[0].length) : text }
        : JSON.parse(text.replace(/^\uFEFF/, ''));
    return { raw, agent: parseAgentDefinition(JSON.stringify(raw), '.json') };
}

function legacyId(agent, scope, source) {
    const key = slug(agent.slug);
    if (!agent.slug || key === 'unnamed' || !/^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/.test(key)) {
        throw new Error('Legacy definition needs a valid name or slug: ' + source);
    }
    return scope + '.' + key;
}

async function readDirectory(dir, scope) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const sources = [];
    const instructions = new Set();
    for (const entry of entries.sort((a, b) => compare(a.name, b.name))) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!entry.isFile() || !['.yaml', '.yml', '.json', '.md'].includes(ext)) continue;
        const source = path.join(dir, entry.name);
        const text = await fs.readFile(source, 'utf8');
        const yaml = ext === '.yaml' || ext === '.yml' ? load(text, { schema: JSON_SCHEMA, filename: source }) : null;
        if (yaml?.kind === 'Agent' || String(yaml?.apiVersion).startsWith('agents.bahulam.ai/')) {
            const { definition } = parseDefinition({ filename: entry.name, yaml: text });
            instructions.add(path.resolve(dir, resolveInstructionPath(entry.name, definition.spec.instructions)));
            const { id, version, aliases = [] } = definition.metadata;
            sources.push({ source, record: { scope, id, version, aliases, source, format: 'yaml-v1', overrides: definition.overrides || [] } });
        } else if (ext !== '.md' || frontmatter.test(text)) {
            sources.push({ source, text, ext });
        }
    }
    return sources.filter(entry => !instructions.has(entry.source)).map(entry => {
        if (entry.record) return entry.record;
        const { raw, agent } = readLegacy(entry.text, entry.ext);
        return { scope, id: legacyId(agent, scope, entry.source), version: raw?.version ?? 1, aliases: agent.aliases.map(slug),
            source: entry.source, format: 'legacy-' + entry.ext.slice(1), warning: 'Legacy definition. Review a migration preview.' };
    });
}

const keys = entry => [entry.id, ...entry.aliases];
const targets = (ref, entry) => ref.scope === entry.scope && ref.id === entry.id && ref.version === entry.version;

export function resolveAgentSources(records) {
    const ordered = [...records].sort((a, b) => compare(a.source, b.source) || compare(a.id, b.id));
    const identities = new Map();
    const suppressed = new Set();
    for (const entry of ordered) {
        for (const key of keys(entry)) {
            const matches = identities.get(key) || [];
            const peer = matches.find(item => item.scope === entry.scope);
            if (peer) throw new Error('Duplicate ' + entry.scope + ' identity ' + key + ': ' + peer.source + ' and ' + entry.source);
            identities.set(key, [...matches, entry]);
        }
        for (const ref of entry.overrides || []) {
            const [target] = ordered.filter(peer => targets(ref, peer));
            if (!target || rank[entry.scope] <= rank[target.scope] || !keys(entry).some(key => keys(target).includes(key))) {
                throw new Error('Invalid override in ' + entry.source + ': ' + JSON.stringify(ref));
            }
        }
    }
    for (const winner of [...ordered].sort((a, b) => rank[b.scope] - rank[a.scope])) {
        if (suppressed.has(winner)) continue;
        for (const key of keys(winner)) {
            for (const peer of identities.get(key)) {
                if (peer === winner || suppressed.has(peer)) continue;
                if (!(winner.overrides || []).some(ref => targets(ref, peer))) {
                    throw new Error('Cross-scope identity ' + key + ' needs an explicit versioned override: ' + winner.source + ' and ' + peer.source);
                }
                suppressed.add(peer);
            }
        }
    }
    return ordered.map(entry => ({ ...entry, selected: !suppressed.has(entry) }));
}

export async function discoverAgentSources({ project, workbench, home = bahulamHome(), migration = null }) {
    const scopes = [
        ['project', path.join(project, '.bahulam', 'agents')],
        ...(workbench ? [['workbench', path.join(workbench, 'agents')]] : []),
        ['global', path.join(home, 'agents')],
    ];
    const dirs = new Set();
    const records = [];
    for (const [scope, dir] of scopes) {
        const real = await fs.realpath(dir).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (!real) continue;
        if (dirs.has(real)) throw new Error('The same source directory was supplied in two scopes: ' + real);
        dirs.add(real);
        records.push(...await readDirectory(real, scope));
    }
    const plugins = new PluginRegistry({ pluginDirs: [path.join(home, 'plugins')], strictDiscovery: true }).scan();
    if (plugins.errors.length) {
        throw new Error('Invalid installed plugin manifests: ' + plugins.errors.map(error => error.plugin + ': ' + error.message).join('; '));
    }
    for (const agent of plugins.listAgents()) {
        const manifest = plugins.get(agent._plugin_name);
        records.push({ scope: 'plugin', id: 'plugin.' + slug(agent._plugin_name) + '.' + slug(agent.slug),
            version: manifest.metadata.version, aliases: (agent.aliases || []).map(slug),
            format: 'plugin-manifest', source: manifest._dir + ' (' + agent.slug + ')' });
    }
    if (migration) {
        const { definition, original, source } = migration;
        const { id, version, aliases = [] } = definition.metadata;
        const index = records.findIndex(row => row.scope === 'project' && row.source === original
            && row.id === id && row.format.startsWith('legacy-'));
        if (index < 0) throw new Error('Approved migration has no matching legacy source in discovery');
        records.splice(index, 1, { scope: 'project', id, version, aliases, source, format: 'yaml-v1', overrides: definition.overrides || [] });
    }
    return resolveAgentSources(records);
}

export async function previewLegacyMigration({ source, scope, toolMap, timeout, maxTurns, access, execution = 'a2a' }) {
    const ext = path.extname(source).toLowerCase();
    if (!['.json', '.md'].includes(ext)) throw new Error('Migration accepts legacy JSON and Markdown.');
    source = await fs.realpath(source);
    const bytes = await fs.readFile(source);
    const { raw, agent } = readLegacy(bytes.toString('utf8'), ext);
    if (!agent.prompt?.trim()) throw new Error('There are no legacy instructions to preserve.');
    if (!Array.isArray(raw.tools)) throw new Error('Declare an explicit legacy tool list before migrating.');
    const id = legacyId(agent, scope, source);
    for (const key of toolMap.keys()) {
        if (!agent.tools.includes(key)) throw new Error('Unexpected legacy tool mapping: ' + key);
    }
    const tools = agent.tools.map(name => {
        if (!toolMap.has(name)) throw new Error('Map legacy tool ' + name + ' explicitly with --tool ' + name + '=<namespaced-id>');
        return toolMap.get(name);
    });
    const supported = new Set(['id', 'slug', 'name', 'description', 'aliases', 'role', 'prompt', 'tools',
        'can_delegate', 'max_iterations', 'maxTurns', 'max_turns']);
    const capabilities = raw.capabilities;
    const skills = Array.isArray(capabilities) && capabilities.every(id => typeof id === 'string' && /^[a-z][a-z0-9_.-]*$/u.test(id))
        ? [...new Set(capabilities)].map(id => ({ id, name: id })) : undefined;
    if (skills) supported.add('capabilities');
    const stem = path.basename(source, path.extname(source));
    const yaml = dump({
        apiVersion: 'agents.bahulam.ai/v1', kind: 'Agent',
        metadata: { id, version: 1, name: agent.name, description: agent.description, aliases: agent.aliases.map(slug) },
        spec: { role: agent.role, instructions: './' + stem + '.prompt.md',
            model: { policy: 'platform-default', route: 'platform' }, tools: { allow: tools },
            ...(skills ? { skills } : {}),
            delegation: { allowed: agent.can_delegate }, execution: { kind: execution, root: '.', access },
            limits: { max_turns: agent.max_iterations ?? maxTurns, timeout_seconds: timeout } },
    });
    parseDefinition({ filename: stem + '.yaml', yaml });
    return { id, scope, source, sourceHash: digest(bytes), stem, yaml, instructions: agent.prompt, toolMappings: [...toolMap],
        needsManualReview: Object.keys(raw).filter(key => !supported.has(key)).sort(compare) };
}

export async function stageLegacyMigration(preview, home = bahulamHome(), omitFields = []) {
    const acknowledged = new Set(omitFields);
    if (acknowledged.size !== preview.needsManualReview.length
        || preview.needsManualReview.some(field => !acknowledged.has(field))) {
        throw new Error('Resolve unsupported legacy fields before staging: ' + preview.needsManualReview.join(', '));
    }
    const parent = path.join(home, 'factory', 'migrations');
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    const dir = path.join(parent, preview.id);
    await fs.mkdir(dir, { mode: 0o700 });
    const receipt = { id: preview.id, scope: preview.scope, source: preview.source, sourceHash: preview.sourceHash,
        yaml: preview.stem + '.yaml', instructions: preview.stem + '.prompt.md',
        yamlHash: digest(preview.yaml), instructionsHash: digest(preview.instructions),
        omittedLegacyFields: preview.needsManualReview };
    const outputs = [[receipt.yaml, preview.yaml], [receipt.instructions, preview.instructions],
        ['migration.json', JSON.stringify(receipt, null, 2) + '\n']];
    try {
        for (const [filename, text] of outputs) {
            await fs.writeFile(path.join(dir, filename), text, { flag: 'wx', mode: 0o600 });
        }
    } catch (error) {
        for (const [filename] of outputs) await fs.rm(path.join(dir, filename), { force: true });
        await fs.rmdir(dir);
        throw error;
    }
    return dir;
}

/** Resolve one project source, optionally choosing a reviewed staged migration. */
export async function selectProjectAgent({ project, agentId, approvedSource, workbench, home = bahulamHome() }) {
    let migration = null;
    if (approvedSource) {
        if (!/^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+$/.test(agentId)) throw new Error('Invalid agent ID');
        const stagingRoot = await fs.realpath(path.join(home, 'factory', 'migrations'));
        const stage = path.join(stagingRoot, agentId);
        const yaml = await fs.realpath(path.resolve(project, approvedSource));
        if (await fs.realpath(stage) !== stage || path.dirname(yaml) !== stage) {
            throw new Error('Approval must identify the staged YAML for ' + agentId);
        }
        const receipt = JSON.parse(await fs.readFile(path.join(stage, 'migration.json'), 'utf8'));
        if (receipt.id !== agentId || receipt.scope !== 'project' || path.basename(yaml) !== receipt.yaml) {
            throw new Error('Staged profile does not match the requested project identity');
        }
        const original = await fs.realpath(receipt.source);
        const authored = await fs.realpath(path.join(project, '.bahulam', 'agents'));
        if (path.dirname(original) !== authored || digest(await fs.readFile(original)) !== receipt.sourceHash) {
            throw new Error('Original legacy profile is outside this project or changed since migration');
        }
        const yamlText = await fs.readFile(yaml, 'utf8');
        const { definition } = parseDefinition({ filename: receipt.yaml, yaml: yamlText });
        const instruction = await fs.realpath(path.join(stage, resolveInstructionPath(receipt.yaml, definition.spec.instructions)));
        if (path.dirname(instruction) !== stage || path.basename(instruction) !== receipt.instructions) {
            throw new Error('Staged instructions do not match the migration receipt');
        }
        const instructionText = await fs.readFile(instruction, 'utf8');
        if (definition.metadata.id !== agentId || digest(yamlText) !== receipt.yamlHash
            || digest(instructionText) !== receipt.instructionsHash) {
            throw new Error('Staged migration changed since preview');
        }
        migration = { source: yaml, original, stage, yamlText, instructionText, definition };
    }

    const records = await discoverAgentSources({ project, workbench, home, migration });
    const selected = records.find(row => row.id === agentId && row.scope === 'project' && row.selected);
    if (!selected || selected.format !== 'yaml-v1') {
        throw new Error('No selected project YAML for ' + agentId + '. Legacy definitions require an approved staged migration.');
    }
    return migration || { source: selected.source };
}
