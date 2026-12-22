import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const windows = process.platform === 'win32';

/** Resolve storage layout only. V2 callers must still authorize and verify storage. */
export function knowledgeIndexPath(projectStorage, version, module, submodule) {
    if (version === 'v1' && module === undefined && submodule === undefined) {
        return path.join(projectStorage, 'indexes', 'v1');
    }
    if (version === 'v2' && module === 'code' && submodule === undefined) {
        return path.join(projectStorage, 'indexes', 'v2', 'code');
    }
    if (version === 'v2' && module === 'text' && submodule === 'project-context') {
        return path.join(projectStorage, 'indexes', 'v2', 'text', 'project-context');
    }
    throw new Error('Unsupported Knowledge Engine index version or module.');
}

function inspect(location) {
    try {
        return fs.lstatSync(location);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
    }
}

function validateDirectory(location) {
    const entry = inspect(location);
    if (entry && !entry.isDirectory()) throw conflict(location);
    return entry;
}

function conflict(location) {
    return new Error(`Unexpected V1 index storage entry at ${location}. No index was moved or replaced.`);
}

function v1Layout(projectStorage) {
    const canonical = knowledgeIndexPath(projectStorage, 'v1');
    const legacy = path.join(projectStorage, 'index');
    validateDirectory(path.dirname(projectStorage));
    validateDirectory(projectStorage);
    validateDirectory(path.dirname(canonical));
    const alias = inspect(canonical);
    const backing = validateDirectory(legacy);
    if (alias && (!alias.isSymbolicLink() || !backing
        || path.relative(path.resolve(path.dirname(canonical), fs.readlinkSync(canonical)), path.resolve(legacy)) !== ''
        || path.relative(fs.realpathSync.native(legacy), fs.realpathSync.native(canonical)) !== '')) {
        throw conflict(canonical);
    }
    return { canonical, legacy, alias, backing };
}

export function resolveV1IndexPath(projectStorage) {
    const { canonical, legacy, alias } = v1Layout(projectStorage);
    return alias ? canonical : legacy;
}

function publishAlias(legacy, canonical) {
    const target = path.resolve(legacy);
    if (!windows) {
        fs.symlinkSync(target, canonical, 'dir');
        return;
    }
    // Windows creates the directory before assigning its reparse point. Stage
    // the junction so readers never see that intermediate state at indexes/v1.
    const staging = path.join(path.dirname(canonical), `.v1-link-${randomUUID()}`);
    fs.symlinkSync(target, staging, 'junction');
    try {
        // Windows refuses to rename a directory over an existing directory or junction.
        fs.renameSync(staging, canonical);
    } catch (error) {
        fs.unlinkSync(staging);
        throw error;
    }
}

/** Publish the versioned name for one existing index without moving its contents. */
export function linkV1Index(projectStorage) {
    const { canonical, legacy, alias, backing } = v1Layout(projectStorage);
    if (alias) return canonical;
    if (!backing) throw new Error(`Legacy V1 index directory is missing at ${legacy}.`);
    fs.mkdirSync(path.dirname(canonical), { recursive: true });
    try {
        publishAlias(legacy, canonical);
    } catch (error) {
        // A concurrent publisher may have already installed the same alias.
        if (!v1Layout(projectStorage).alias) throw error;
    }
    return v1Layout(projectStorage).canonical;
}

/** Initialize fresh storage. Existing legacy installations require explicit migration. */
export function prepareV1IndexPath(projectStorage) {
    const { canonical, legacy, alias, backing } = v1Layout(projectStorage);
    if (alias) return canonical;
    if (backing) return legacy;
    fs.mkdirSync(legacy, { recursive: true });
    try {
        return linkV1Index(projectStorage);
    } catch (error) {
        // Restricted Node runtimes and some filesystems cannot create aliases.
        // The old path remains a complete, usable V1 store in those environments.
        if (!['ERR_ACCESS_DENIED', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
        return resolveV1IndexPath(projectStorage);
    }
}

/** Run with updated CLI consumers stopped. Remove only the verified alias. */
export function unlinkV1Index(projectStorage) {
    const { canonical, legacy, alias } = v1Layout(projectStorage);
    if (alias) fs.unlinkSync(canonical);
    return legacy;
}
