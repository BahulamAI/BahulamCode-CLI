import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { bahulamHome, pluginDirs } from '../core/paths.mjs';
import { preflightPlugin } from './preflight.mjs';
import { PluginRegistry } from './registry.mjs';

export const compiledPluginDirectory = () => path.join(bahulamHome(), 'factory', 'compiled-plugins');
const base = () => path.join(bahulamHome(), 'factory', 'plugin-proposals');
const MANIFEST_RECEIPT = '.bahulam-approved-install.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function snapshot(root, destination, installed = false) {
    const files = [];
    let total = 0;
    async function walk(relative) {
        const dir = path.join(root, relative);
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))) {
            if (!relative && entry.name === MANIFEST_RECEIPT && installed) continue;
            if ([MANIFEST_RECEIPT, '.git', 'node_modules', '.env'].includes(entry.name.toLowerCase())
                || entry.name.toLowerCase().startsWith('.env.')) throw new Error('Remove excluded package entry: ' + entry.name);
            const name = path.join(relative, entry.name);
            if (entry.isDirectory()) { await walk(name); continue; }
            if (!entry.isFile()) throw new Error('Expected only regular package files: ' + name);
            const source = path.join(root, name);
            const bytes = await fs.readFile(source);
            total += bytes.length;
            if (total > 16 * 1024 * 1024 || files.length >= 1000) throw new Error('Plugin proposal exceeds package limits');
            files.push([name.split(path.sep).join('/'), hash(bytes)]);
            if (destination) {
                const target = path.join(destination, name);
                await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
                await fs.writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
            }
        }
    }
    await walk('');
    return hash(JSON.stringify(files));
}

async function validatePackage(dir) {
    const checked = await preflightPlugin(dir, { staticOnly: true });
    if (!checked.ok) throw new Error(checked.errors.join('\n'));
    const { name, version } = checked.manifest.metadata;
    if (!/^[a-z][a-z0-9-]{1,63}$/u.test(name) || !version) throw new Error('Package needs a lowercase plugin name and version');
    return { name, version, warnings: checked.warnings };
}

export async function proposePluginInstall(source, { authoring } = {}) {
    await fs.mkdir(base(), { recursive: true, mode: 0o700 });
    const temporary = await fs.mkdtemp(path.join(base(), '.stage-'));
    try {
        const payload = path.join(temporary, 'package');
        await fs.mkdir(payload, { mode: 0o700 });
        const digest = await snapshot(await fs.realpath(source), payload);
        const record = { ...await validatePackage(payload), digest, proposedAt: new Date().toISOString(), ...(authoring && { authoring }) };
        await fs.writeFile(path.join(temporary, 'proposal.json'), JSON.stringify(record, null, 2), { mode: 0o600 });
        await fs.rename(temporary, path.join(base(), digest));
        return record;
    } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

export async function approvePluginInstall(digest) {
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error('Approval requires the exact plugin package hash.');
    const proposalDir = path.join(base(), digest);
    const record = JSON.parse(await fs.readFile(path.join(proposalDir, 'proposal.json'), 'utf8'));
    const temporary = await fs.mkdtemp(path.join(base(), '.install-'));
    const receipt = path.join(proposalDir, 'approval.json');
    try {
        const payload = path.join(temporary, 'package');
        await fs.mkdir(payload, { mode: 0o700 });
        if (await snapshot(path.join(proposalDir, 'package'), payload) !== digest
            || record.digest !== digest) throw new Error('Staged package changed after validation.');
        const checked = await validatePackage(payload);
        if (checked.name !== record.name || checked.version !== record.version) throw new Error('Staged plugin identity changed.');
        if (new PluginRegistry({ pluginDirs: [...pluginDirs(), compiledPluginDirectory()] }).scan().get(checked.name)) throw new Error('A plugin with this name is already installed.');
        const dir = record.authoring ? compiledPluginDirectory() : path.join(bahulamHome(), 'plugins');
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const target = path.join(dir, checked.name);
        const lockPath = path.join(dir, '.' + checked.name + '.install.lock');
        const lock = await fs.open(lockPath, 'wx', 0o600);
        let recorded = false;
        try {
            try {
                await fs.lstat(target);
                throw new Error('Plugin installation path already exists.');
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
            const approved = { ...record, approvedAt: new Date().toISOString(), approvedBy: userInfo().username,
                installedAt: new Date().toISOString(), installation: target };
            await fs.writeFile(receipt, JSON.stringify(approved, null, 2), { flag: 'wx', mode: 0o600 });
            recorded = true;
            await fs.writeFile(path.join(payload, MANIFEST_RECEIPT), JSON.stringify({ digest }), { flag: 'wx', mode: 0o600 });
            await fs.rename(payload, target);
            return approved;
        } catch (error) {
            if (recorded) await fs.rm(receipt, { force: true });
            throw error;
        } finally {
            await lock.close();
            await fs.unlink(lockPath);
        }

    } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}


export async function auditPluginInstall(digest) {
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error('Provide a valid plugin package hash.');
    const directory = path.join(base(), digest);
    const proposal = JSON.parse(await fs.readFile(path.join(directory, 'proposal.json'), 'utf8'));
    if (await snapshot(path.join(directory, 'package')) !== digest || proposal.digest !== digest) {
        throw new Error('Staged package changed after validation.');
    }
    let approval;
    try { approval = JSON.parse(await fs.readFile(path.join(directory, 'approval.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const verified = approval ? await approvedInstallDigest(await fs.realpath(approval.installation), proposal) === digest : false;
    return { proposal, package: path.join(directory, 'package'), approval: approval ?? null, verified };
}

export async function approvedInstallDigest(dir, { name, version }) {
    let marker;
    try { marker = JSON.parse(await fs.readFile(path.join(dir, MANIFEST_RECEIPT), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!/^[a-f0-9]{64}$/u.test(marker.digest)) throw new Error('Invalid plugin installation receipt.');
    const approval = JSON.parse(await fs.readFile(path.join(base(), marker.digest, 'approval.json'), 'utf8'));
    if (!approval.approvedAt || approval.digest !== marker.digest || approval.name !== name
        || approval.version !== version || await fs.realpath(approval.installation) !== dir
        || await snapshot(dir, null, true) !== marker.digest) {
        throw new Error('Installed plugin differs from the approved package: ' + name);
    }
    return marker.digest;
}
