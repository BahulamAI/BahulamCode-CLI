import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const GENERATION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ARTIFACT = /^[a-z][a-z0-9_-]{0,58}\.(?:json|sqlite3)$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_ARTIFACT = 64 * 1024 * 1024;
const MAX_MANIFEST = 16 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function error(code, message) {
    return Object.assign(new Error(message), { code: `ERR_KNOWLEDGE_INDEX_${code}` });
}

function directory(location, create) {
    if (create) {
        try { fs.mkdirSync(location); } catch (cause) { if (cause.code !== 'EEXIST') throw cause; }
    }
    if (!fs.lstatSync(location).isDirectory() || fs.realpathSync.native(location) !== location) {
        throw error('INTEGRITY', 'The index location must be a regular directory.');
    }
    return location;
}

function file(location, cap) {
    const info = fs.lstatSync(location);
    if (!info.isFile() || info.size > cap) throw error('INTEGRITY', 'Index file is invalid or oversized.');
    const bytes = fs.readFileSync(location);
    if (bytes.length > cap) throw error('INTEGRITY', 'Index file is oversized.');
    return bytes;
}

function writeNew(location, bytes) {
    const fd = fs.openSync(location, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
}

export function createGenerationStore({ admission, projectRoot, revision, requiredArtifacts, verifySource, observeIntegrity }) {
    const names = [...new Set(requiredArtifacts)].sort();
    if (!names.length || names.length > 64 || names.some(name => !ARTIFACT.test(name) || name === 'manifest.json')
        || typeof verifySource !== 'function') {
        throw error('CONFIG', 'Generation storage requires safe artifact names and a source verifier.');
    }

    function layout(operation, create = false) {
        const root = admission.indexLocation(projectRoot, revision, operation);
        if (create) {
            const missing = [];
            for (let cursor = root; !fs.existsSync(cursor); cursor = path.dirname(cursor)) missing.unshift(cursor);
            for (const location of missing) directory(location, true);
        }
        directory(root, false);
        return {
            generations: directory(path.join(root, 'generations'), create),
            publications: directory(path.join(root, 'publications'), create),
        };
    }

    function readJSON(location) {
        try { return JSON.parse(file(location, MAX_MANIFEST)); } catch (cause) {
            if (cause.code === 'ENOENT') throw cause;
            throw error('INTEGRITY', 'Index manifest or publication record is invalid.');
        }
    }

    function latest({ publications }) {
        let previous = 'initial';
        let record = null;
        const seen = new Set();
        for (;;) {
            let next;
            try { next = readJSON(path.join(publications, previous + '.json')); } catch (cause) {
                if (cause.code === 'ENOENT') return { previous, record };
                throw cause;
            }
            if (typeof next?.id !== 'string' || !GENERATION.test(next.id) || next.previous !== previous
                || typeof next.manifest !== 'string' || !HASH.test(next.manifest) || seen.has(next.id)
                || seen.size >= 10000) throw error('INTEGRITY', 'Index publication chain is invalid.');
            seen.add(next.id);
            record = next;
            previous = next.id;
        }
    }

    function verify(layout, id, expectedIdentity, expectedManifest) {
        if (typeof id !== 'string' || !GENERATION.test(id)) throw error('INTEGRITY', 'Invalid generation identifier.');
        const started = performance.now();
        try {
            const location = directory(path.join(layout.generations, id), false);
            const bytes = file(path.join(location, 'manifest.json'), MAX_MANIFEST);
            const manifest = JSON.parse(bytes);
            const current = manifest.identity;
            if (expectedManifest && digest(bytes) !== expectedManifest) throw error('INTEGRITY', 'Manifest digest mismatch.');
            if (current?.revision !== expectedIdentity.revision) {
                throw error('REVISION', 'The active generation belongs to another revision.');
            }
            if (manifest.id !== id || current.engine !== expectedIdentity.engine || current.schema !== expectedIdentity.schema
                || current.projectHash !== expectedIdentity.projectHash
                || Object.keys(manifest.artifacts).sort().join() !== names.join()) {
                throw error('INTEGRITY', 'Generation identity or artifact list is invalid.');
            }
            const artifacts = Object.fromEntries(names.map(name => {
                const data = file(path.join(location, name), MAX_ARTIFACT);
                if (digest(data) !== manifest.artifacts[name]) throw error('INTEGRITY', 'Artifact digest mismatch.');
                return [name, data];
            }));
            if (verifySource(expectedIdentity, artifacts, location) !== true) throw error('INTEGRITY', 'Source verification failed.');
            return { id, artifacts, manifest: digest(bytes), location, previous: manifest.previous };
        } catch (cause) {
            if (cause.code?.startsWith('ERR_KNOWLEDGE_INDEX_')) throw cause;
            throw error('INTEGRITY', 'Generation is incomplete or corrupted.');
        } finally {
            observeIntegrity?.(performance.now() - started);
        }
    }

    function readActive() {
        const identity = admission.verifyRetrieval(projectRoot, revision);
        let locations;
        try { locations = layout('retrieve'); } catch (cause) {
            if (cause.code === 'ENOENT') throw error('UNAVAILABLE', 'No active V2 generation exists.');
            throw cause;
        }
        const { record } = latest(locations);
        if (!record) throw error('UNAVAILABLE', 'No active V2 generation exists.');
        const verified = verify(locations, record.id, identity, record.manifest);
        if (verified.previous !== record.previous) throw error('INTEGRITY', 'Publication predecessor mismatch.');
        return { id: record.id, artifacts: verified.artifacts };
    }

    return Object.freeze({
        predecessor() {
            return latest(layout('index', true)).previous;
        },
        stage(artifacts, expectedPrevious) {
            const identity = admission.verifyIndex(projectRoot, revision);
            if (Object.keys(artifacts).sort().join() !== names.join() || names.some(name =>
                !Buffer.isBuffer(artifacts[name]) || artifacts[name].length > MAX_ARTIFACT)) {
                throw error('INTEGRITY', 'Staging requires every configured artifact within its byte limit.');
            }
            const locations = layout('index', true);
            const { previous } = latest(locations);
            if (expectedPrevious !== undefined && previous !== expectedPrevious) {
                throw error('CONFLICT', 'A different generation was published while this index was built.');
            }
            const id = randomUUID();
            const location = directory(path.join(locations.generations, id), true);
            for (const name of names) writeNew(path.join(location, name), artifacts[name]);
            const hashes = Object.fromEntries(names.map(name => [name, digest(artifacts[name])]));
            writeNew(path.join(location, 'manifest.json'), JSON.stringify({ id, identity, artifacts: hashes, previous }));
            verify(locations, id, identity);
            return Object.freeze({ id, expectedPrevious: previous });
        },
        publish({ id, expectedPrevious }) {
            const identity = admission.verifyIndex(projectRoot, revision);
            const locations = layout('index');
            if (latest(locations).previous !== expectedPrevious) {
                throw error('CONFLICT', 'A different generation was published while this index was staged.');
            }
            const verified = verify(locations, id, identity);
            if (verified.previous !== expectedPrevious) {
                throw error('CONFLICT', 'The staged generation belongs to a different activation slot.');
            }
            const pending = path.join(verified.location, randomUUID() + '.publication');
            writeNew(pending, JSON.stringify({ id, previous: expectedPrevious, manifest: verified.manifest }));
            // An exclusive hard link publishes the complete record without ever
            // replacing an existing slot, including on Windows NTFS.
            try { fs.linkSync(pending, path.join(locations.publications, expectedPrevious + '.json')); } catch (cause) {
                if (cause.code === 'EEXIST') throw error('CONFLICT', 'Another index publisher won the activation slot.');
                throw error('PUBLICATION', 'The filesystem could not publish an index activation record.');
            }
        },
        read() {
            return readActive().artifacts;
        },
        readActive,
        activeGeneration() {
            const locations = layout('retrieve');
            const identity = admission.identity;
            const { record } = latest(locations);
            if (!record) throw error('UNAVAILABLE', 'No active V2 generation exists.');
            const location = directory(path.join(locations.generations, record.id), false);
            const bytes = file(path.join(location, 'manifest.json'), MAX_MANIFEST);
            const manifest = JSON.parse(bytes);
            if (manifest.id !== record.id || manifest.previous !== record.previous || digest(bytes) !== record.manifest
                || !Object.keys(identity).every(key => identity[key] === manifest.identity?.[key])) {
                throw error('INTEGRITY', 'The active V2 generation no longer matches this revision.');
            }
            return record.id;
        },
    });
}
