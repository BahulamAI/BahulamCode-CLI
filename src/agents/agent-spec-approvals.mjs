import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bahulamHome, projectHash } from '../core/paths.mjs';
import { compileInstalledAgent, loadCompiledAgent, writeCompiledAgent } from './agent-spec-local.mjs';
import { PluginRegistry } from '../plugins/registry.mjs';
import { verifyAgentSpec } from './agent-spec-compiler.mjs';

const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+$/u;
const rootDirectory = root => path.join(bahulamHome(), 'factory', 'agent-approvals', projectHash(root));

async function readRecord(filename) {
    try { return JSON.parse(await fs.readFile(filename, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function publishRecord(filename, data, replace = false) {
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temporary = filename + '.' + randomUUID() + '.tmp';
    try {
        await fs.writeFile(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        if (replace) await fs.rename(temporary, filename);
        else await fs.link(temporary, filename);
    } finally { await fs.rm(temporary, { force: true }); }
}

function pluginRuntimeVersion(spec) {
    if (spec.execution.kind !== 'plugin') return null;
    const [, provider, slug, ...extra] = spec.metadata.id.split('.');
    if (!provider || !slug || extra.length || !spec.metadata.id.startsWith('plugin.')) {
        throw new Error('Use plugin.<provider>.<agent-slug> for a compiled plugin agent.');
    }
    const registry = new PluginRegistry({ strictDiscovery: true }).scan();
    if (!registry.listAgents().some(agent => agent._plugin_name === provider && agent.slug === slug)) {
        throw new Error('The specified plugin agent is not installed.');
    }
    return registry.get(provider).metadata.version;
}

export async function proposeAgentSpec({ cwd, source, agentId, approvedSource, toolIds }) {
    const root = await fs.realpath(cwd);
    const candidate = await compileInstalledAgent({ cwd: root, source, agentId, approvedSource, approvedIds: toolIds, dryRun: true });
    const spec = verifyAgentSpec(candidate.json);
    await loadCompiledAgent({ json: candidate.json, approvedIds: spec.tools.allow, cwd: root,
        inProcess: spec.execution.kind !== 'a2a' });
    const receipt = { agentId: candidate.agentId, definitionVersion: candidate.definitionVersion,
        definitionHash: candidate.definitionHash, effectiveTools: spec.tools.allow, execution: spec.execution, pluginVersion: pluginRuntimeVersion(spec) };
    const filename = path.join(rootDirectory(root), 'proposals', candidate.definitionHash + '.json');
    try { await publishRecord(filename, { ...receipt, proposedAt: new Date().toISOString(), json: candidate.json }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return receipt;
}

export async function approveAgentSpec({ cwd, hash }) {
    if (!HASH.test(hash)) throw new Error('Approval requires the exact proposed definition hash.');
    const root = await fs.realpath(cwd);
    const directory = rootDirectory(root);
    const proposal = await readRecord(path.join(directory, 'proposals', hash + '.json'));
    if (!proposal || proposal.definitionHash !== hash) throw new Error('Proposal not found for this project.');
    const { spec } = await loadCompiledAgent({ json: proposal.json, approvedIds: proposal.effectiveTools, cwd: root,
        inProcess: proposal.execution.kind !== 'a2a' });
    if (pluginRuntimeVersion(spec) !== proposal.pluginVersion) throw new Error('Plugin agent version changed after proposal.');
    if (spec.definitionHash !== hash || !ID.test(spec.metadata.id)) throw new Error('Proposal identity mismatch.');
    const activeFile = path.join(directory, 'active', spec.execution.kind, spec.metadata.id + '.json');
    const lock = await fs.open(path.join(directory, 'approve.lock'), 'wx', 0o600);
    try {
        const current = await readRecord(activeFile);
        if (current?.definitionHash === hash) return current;
        if (current && current.definitionVersion >= spec.metadata.version) {
            throw new Error('Increment metadata.version before approving a new definition.');
        }
        const compiled = await writeCompiledAgent({ cwd: root, candidate: proposal });
        const approvalFile = path.join(directory, 'approved', hash + '.json');
        let approved = await readRecord(approvalFile);
        if (!approved) {
            approved = { ...compiled, effectiveTools: spec.tools.allow, pluginVersion: proposal.pluginVersion, approvedAt: new Date().toISOString() };
            await publishRecord(approvalFile, approved);
        }
        await publishRecord(activeFile, { ...approved, activatedAt: new Date().toISOString() }, true);
        return approved;
    } finally {
        await lock.close();
        await fs.unlink(path.join(directory, 'approve.lock'));
    }
}

export async function auditAgentApprovals(cwd) {
    const root = await fs.realpath(cwd);
    const directory = rootDirectory(root);
    async function listRecords(dir) {
        try { return (await fs.readdir(dir)).filter(name => name.endsWith('.json')).sort(); }
        catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    }
    const proposed = [];
    for (const name of await listRecords(path.join(directory, 'proposals'))) {
        const { json, ...review } = await readRecord(path.join(directory, 'proposals', name));
        proposed.push(review);
    }
    const active = [];
    for (const adapter of ['local', 'plugin', 'a2a']) {
        const dir = path.join(directory, 'active', adapter);
        for (const name of await listRecords(dir)) {
            try {
                const record = await readActiveApproval(root, path.join(dir, name));
                const { spec } = await loadCompiledAgent({ artifact: record.artifact, approvedIds: record.effectiveTools,
                    cwd: root, inProcess: adapter !== 'a2a' });
                if (spec.execution.kind !== adapter || spec.metadata.id !== record.agentId
                    || spec.metadata.version !== record.definitionVersion || spec.definitionHash !== record.definitionHash
                    || pluginRuntimeVersion(spec) !== record.pluginVersion) throw new Error('Approved runtime identity does not match.');
                active.push({ ...record, adapter, verified: true });
            } catch (error) { active.push({ adapter, record: name, verified: false, error: error.message }); }
        }
    }
    return { project: root, proposed, active };
}

async function readActiveApproval(root, filename) {
    const active = await readRecord(filename);
    if (!active) return null;
    if (!HASH.test(active.definitionHash)) throw new Error('Invalid active definition hash.');
    const approved = await readRecord(path.join(rootDirectory(root), 'approved', active.definitionHash + '.json'));
    const { activatedAt, ...selection } = active;
    if (!activatedAt || !approved || JSON.stringify(selection) !== JSON.stringify(approved)) {
        throw new Error('Active definition has no matching approval receipt.');
    }
    return approved;
}

export async function approvedWorkbenchCandidate(cwd) {
    const root = await fs.realpath(cwd);
    const directory = path.join(rootDirectory(root), 'active', 'a2a');
    let names;
    try { names = await fs.readdir(directory); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const records = names.filter(name => name.endsWith('.json')).sort();
    if (!records.length) return null;
    if (records.length !== 1) throw new Error('Several A2A definitions are approved for this root. Select the Workbench worker explicitly.');
    const record = await readActiveApproval(root, path.join(directory, records[0]));
    if (!record) throw new Error('The approved worker disappeared before startup.');
    const { spec } = await loadCompiledAgent({ artifact: record.artifact, approvedIds: record.effectiveTools, cwd: root });
    if (spec.metadata.id !== record.agentId || spec.metadata.version !== record.definitionVersion
        || spec.definitionHash !== record.definitionHash) throw new Error('Approved worker does not match its compiled artifact');
    return { ...record, effectiveTools: spec.tools.allow, access: spec.execution.access, approvalBasis: 'local-owner-approval' };
}

export async function loadApprovedInvocation({ cwd, agent }) {
    const slug = String(agent.slug || '').toLowerCase();
    const plugin = agent.source_scope === 'plugin';
    const id = agent.compiledDefinitionId || (plugin && agent._plugin_name
        ? 'plugin.' + agent._plugin_name + '.' + slug : 'project.' + slug);
    if (!ID.test(id) || (!agent.compiledDefinitionId && !plugin && agent.source_scope !== 'project')) return null;
    const root = await fs.realpath(cwd);
    const record = await readActiveApproval(root, path.join(rootDirectory(root), 'active', plugin ? 'plugin' : 'local', id + '.json'));
    if (!record) {
        if (agent.compiledDefinitionId) throw new Error('AgentSpec has no approved definition for ' + id);
        return null;
    }
    const { spec, executor } = await loadCompiledAgent({ artifact: record.artifact, approvedIds: record.effectiveTools,
        cwd: root, inProcess: true });
    if (spec.metadata.id !== id || spec.metadata.version !== record.definitionVersion
        || spec.definitionHash !== record.definitionHash || pluginRuntimeVersion(spec) !== record.pluginVersion || spec.execution.kind !== (plugin ? 'plugin' : 'local')) {
        throw new Error('Active approval does not match this agent or adapter: ' + id);
    }
    return { spec, executor };
}

