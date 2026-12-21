import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createTextAdmission } from './admission.mjs';
import { createGenerationStore } from './generation-store.mjs';
import { startCodeWorker } from './worker-client.mjs';

const MODULE = 'text-project-context';
const DATABASE = 'text.sqlite3';
const METADATA = 'text.json';
const ARTIFACT_LIMIT = 64 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hasSidecars = database => ['-wal', '-shm', '-journal'].some(suffix => fs.existsSync(database + suffix));

function rejected(code, detail) {
    return Object.assign(new Error(detail), { code: 'ERR_KNOWLEDGE_TEXT_' + code });
}

function artifact(location) {
    const info = fs.lstatSync(location);
    if (!info.isFile() || info.size > ARTIFACT_LIMIT) throw rejected('INTEGRITY', 'Invalid Text artifact.');
    const bytes = fs.readFileSync(location);
    if (bytes.length > ARTIFACT_LIMIT) throw rejected('INTEGRITY', 'Text artifact is oversized.');
    return bytes;
}

function storeFor(admission, projectRoot, revision, repository) {
    return createGenerationStore({
        admission, projectRoot, revision, requiredArtifacts: [DATABASE, METADATA],
        verifySource: (identity, entries, location) => {
            const metadata = JSON.parse(entries[METADATA]);
            return metadata.module === MODULE && metadata.repository === repository
                && metadata.retrieval === 'stage-a-bm25-fts5-exact-v1'
                && metadata.chunking === 'project-markdown-v1' && HASH.test(metadata.fingerprint)
                && Object.keys(identity).every(key => metadata.identity?.[key] === identity[key])
                && !hasSidecars(path.join(location, DATABASE))
                && entries[DATABASE].subarray(0, 16).equals(Buffer.from('SQLite format 3\0'));
        },
    });
}

/** Trusted owner worker seam. Application entry points do not select this profile. */
export async function openV2Text({
    projectRoot, revision, repository, authorize, operation, previousRevision,
    runtimeDirectory, interpreter, tools, expectedBuild, requestMs = 180000,
}) {
    if (!['index', 'retrieve'].includes(operation) || (previousRevision !== undefined && operation !== 'index')
        || typeof repository !== 'string' || repository.length < 1 || repository.length > 512
        || repository.trim() !== repository) {
        throw rejected('UNSUPPORTED', 'Choose an explicit Text indexing or retrieval operation.');
    }
    const began = performance.now();
    let authorizationMs = 0;
    const measure = fn => (...args) => {
        const time = performance.now();
        try { return fn(...args); } finally { authorizationMs += performance.now() - time; }
    };
    const admissionStarted = performance.now();
    const grant = createTextAdmission({ projectRoot, revision, authorize });
    const admission = Object.freeze({ ...grant,
        verifyIndex: measure(grant.verifyIndex),
        verifyRetrieval: measure(grant.verifyRetrieval),
        indexLocation: measure(grant.indexLocation),
    });
    if (operation === 'index') admission.verifyIndex(projectRoot, revision);
    else admission.verifyRetrieval(projectRoot, revision);
    const admissionMs = performance.now() - admissionStarted;
    const store = storeFor(admission, projectRoot, revision, repository);
    const active = operation === 'retrieve' ? store.readActive() : undefined;
    const predecessor = operation === 'index' ? store.predecessor() : undefined;
    let prior;
    let priorStore;
    if (previousRevision !== undefined) {
        const priorGrant = createTextAdmission({ projectRoot, revision: previousRevision, authorize });
        priorStore = storeFor(priorGrant, projectRoot, previousRevision, repository);
        prior = priorStore.readActive();
        if (prior.id !== predecessor) throw rejected('CONFLICT', 'The previous Text generation changed.');
    }
    const outside = location => {
        const resolved = fs.realpathSync.native(location);
        const relative = path.relative(projectRoot, resolved);
        if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
            throw rejected('CONFIG', 'Text worker storage and tools must be outside the admitted project.');
        }
        return resolved;
    };
    const job = fs.mkdtempSync(path.join(outside(runtimeDirectory), 'v2-text-'));
    const config = { projectRoot, repository, git: outside(tools.git), tokenizer: outside(tools.tokenizer) };
    fs.writeFileSync(path.join(job, 'text-profile.json'), JSON.stringify(config), { flag: 'wx' });
    const copy = (prefix, snapshot) => {
        fs.writeFileSync(path.join(job, prefix + '.sqlite3'), snapshot.artifacts[DATABASE], { flag: 'wx' });
        fs.writeFileSync(path.join(job, prefix + '-text.json'), snapshot.artifacts[METADATA], { flag: 'wx' });
    };
    if (active) copy('restore', active);
    if (prior) copy('prior', prior);
    const checkActive = () => {
        if (store.activeGeneration() !== active.id) {
            throw rejected('CONFLICT', 'The active Text generation changed.');
        }
    };
    const verifyQuery = active && ((project, commit) => {
        if (project !== projectRoot || commit !== revision) return admission.verifyRetrieval(project, commit);
        checkActive();
        return admission.identity;
    });
    // An indexing-only worker authorizes its handshake with the indexing grant.
    const workerAdmission = operation === 'index' ? { ...admission, verifyRetrieval: admission.verifyIndex } : admission;
    const launch = performance.now();
    const worker = await startCodeWorker({
        admission: workerAdmission, projectRoot, revision, runtimeDirectory: job, interpreter,
        script: fileURLToPath(new URL('../../../worker/knowledge_v2_worker/__main__.py', import.meta.url)),
        expectedBuild, textProfile: true, requestMs, verifyQuery,
    });
    const startupMs = performance.now() - launch;
    try {
        const initialized = await worker.text(active ? 'restore' : 'index', projectRoot, revision);
        if (!active && hasSidecars(path.join(job, 'candidate.sqlite3'))) {
            throw rejected('INTEGRITY', 'A sealed Text database cannot have SQLite sidecars.');
        }
        const db = active ? active.artifacts[DATABASE] : artifact(path.join(job, 'candidate.sqlite3'));
        const manifest = active ? active.artifacts[METADATA] : artifact(path.join(job, 'candidate-text.json'));
        if (digest(db) !== initialized.databaseSha256 || digest(manifest) !== initialized.metadataSha256
            || JSON.parse(manifest).fingerprint !== initialized.fingerprint) {
            throw rejected('INTEGRITY', 'Text generation evidence does not match its artifacts.');
        }
        if (!active) {
            if (prior && priorStore.activeGeneration() !== prior.id) {
                throw rejected('CONFLICT', 'The previous Text generation changed during indexing.');
            }
            const staged = store.stage({ [DATABASE]: db, [METADATA]: manifest }, predecessor);
            store.publish(staged);
            await worker.close();
            return { initialization: { ...initialized, generation: staged.id, mode: 'indexed', startupMs,
                roundTripMs: performance.now() - began, admissionMs, authorizationMs, storageBytes: db.length + manifest.length } };
        }
        checkActive();
        return Object.freeze({
            initialization: { ...initialized, generation: active.id, mode: 'restored', startupMs,
                roundTripMs: performance.now() - began, admissionMs, authorizationMs, storageBytes: db.length + manifest.length },
            async retrieve(project, commit, request) {
                const start = performance.now();
                const authorizationStart = authorizationMs;
                const result = await worker.text('retrieve', project, commit, {
                    strategy: 'fts-exact', limit: 20, tokenBudget: 4096, ...request,
                });
                // The store independently authorizes canonical project and revision after every response.
                checkActive();
                if (result.revision !== revision || result.fingerprint !== initialized.fingerprint
                    || result.citations.some(cite => cite.revision !== revision || cite.repo !== repository)) {
                    throw rejected('INTEGRITY', 'Text evidence is outside the active pinned generation.');
                }
                return { ...result, roundTripMs: performance.now() - start,
                    authorizationMs: authorizationMs - authorizationStart };
            },
            close: () => worker.close(),
        });
    } catch (error) {
        await worker.close().catch(() => {});
        throw error;
    }
}
