// Original worker adapter retained only for reference validation.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createGenerationStore } from '../src/context/v2/generation-store.mjs';
import { startCodeWorker } from '../src/context/v2/worker-client.mjs';

const FILE = 'code.json';
const LIMIT = 64 * 1024 * 1024;
const HEX = /^[a-f0-9]{64}$/;
const digest = data => createHash('sha256').update(data).digest('hex');

function artifact(identity, repository, projection, data) {
    try {
        const value = JSON.parse(data);
        return Object.keys(identity).every(key => value.identity[key] === identity[key])
            && value.repository === repository && HEX.test(value.fingerprint) && HEX.test(value.generation)
            && (value.projection ?? null) === projection
            && HEX.test(value.build) && value.blobs && typeof value.blobs === 'object'
            && ['edges', 'sites', 'symbols'].every(key => Array.isArray(value.compiler[key]));
    } catch { return false; }
}

/** Owner-only V2 Code entry point. */
export async function openV2Code({
    admission, projectRoot, revision, repository, runtimeDirectory, interpreter, script,
    expectedBuild, tools, previous, startupMs, requestMs = 180000, shutdownMs, oracleProjection,
}) {
    let authorizationMs = 0;
    let artifactIntegrityMs = 0;
    let querying = false;
    let generationMs = 0;
    const measuredAdmission = Object.freeze({ ...admission,
        ...Object.fromEntries(['verifyIndex', 'verifyRetrieval', 'indexLocation'].map(key => [key, (...args) => {
            const start = performance.now();
            try { return admission[key](...args); }
            finally { authorizationMs += performance.now() - start; }
        }])),
    });
    admission.verifyRetrieval(projectRoot, revision);
    const runtimeRoot = fs.realpathSync.native(runtimeDirectory);
    if (oracleProjection && (!HEX.test(oracleProjection.fingerprint)
        || !Array.isArray(oracleProjection.paths) || oracleProjection.paths.length > 4000
        || oracleProjection.paths.some(file => typeof file !== 'string' || file.length > 1024))) {
        throw new Error('Invalid frozen V2 oracle projection.');
    }
    const projection = oracleProjection?.fingerprint ?? null;
    function outsideProject(location) {
        const absolute = fs.realpathSync.native(location);
        const relative = path.relative(projectRoot, absolute);
        if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
            throw new Error('V2 Code tooling and runtime storage must be outside the admitted project.');
        }
        return absolute;
    }
    outsideProject(runtimeRoot);
    const boundTools = Object.fromEntries(['git', 'node', 'typescript', 'tokenizer'].map(key => [
        key, outsideProject(tools[key]),
    ]));
    const job = fs.mkdtempSync(path.join(runtimeRoot, 'v2-code-'));
    const storeFor = (grant, commit) => createGenerationStore({
        admission: grant, projectRoot, revision: commit, requiredArtifacts: [FILE],
        verifySource: (identity, entries) => artifact(identity, repository, projection, entries[FILE]),
        observeIntegrity: ms => { artifactIntegrityMs += ms; },
    });
    const store = storeFor(measuredAdmission, revision);
    let current;
    const loadStarted = performance.now();
    try { current = store.read()[FILE]; } catch (error) {
        if (!['ERR_KNOWLEDGE_INDEX_UNAVAILABLE', 'ERR_KNOWLEDGE_INDEX_REVISION'].includes(error.code)) throw error;
    }
    const artifactLoadMs = performance.now() - loadStarted;
    if (!current) admission.verifyIndex(projectRoot, revision);
    const previousSlot = current ? undefined : store.predecessor();
    const restoredSlot = current ? store.activeGeneration() : undefined;
    fs.writeFileSync(path.join(job, 'code-profile.json'), JSON.stringify({
        ...boundTools, projectRoot, repository, ...(oracleProjection ? { oracleProjection } : {}),
    }), { flag: 'wx' });
    if (current) {
        fs.writeFileSync(path.join(job, 'restore.json'), current, { flag: 'wx' });
    } else if (previous) {
        const prior = storeFor(previous.admission, previous.revision).read()[FILE];
        fs.writeFileSync(path.join(job, 'prior.json'), prior, { flag: 'wx' });
    }
    let active = restoredSlot;
    function activeChecked() {
        const checking = performance.now();
        const authBefore = authorizationMs;
        try { return store.activeGeneration() === active; }
        finally { generationMs += Math.max(0, performance.now() - checking - (authorizationMs - authBefore)); }
    }
    function verifyQuery(project, commit) {
        if (project !== projectRoot || commit !== revision) return measuredAdmission.verifyRetrieval(project, commit);
        // activeGeneration authorizes the bound project and revision through indexLocation.
        if (!activeChecked()) throw new Error('The active V2 Code generation changed.');
        return admission.identity;
    }
    const launch = performance.now();
    const worker = await startCodeWorker({
        interpreter, script, runtimeDirectory: job, expectedBuild, admission: measuredAdmission, projectRoot, revision,
        startupMs, requestMs, shutdownMs, codeProfile: true, verifyQuery,
    });
    const startup = performance.now() - launch;
    const started = performance.now();
    let initialization;
    let publicationMs = 0;
    try {
        initialization = await worker.code(current ? 'restore' : 'index', projectRoot, revision);
        const publicationStarted = performance.now();
        if (!current) {
            const file = path.join(job, 'candidate.json');
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.size > LIMIT) throw new Error('Invalid V2 Code generation file.');
            const data = fs.readFileSync(file);
            if (data.length > LIMIT || digest(data) !== initialization.artifactSha256) {
                throw new Error('V2 Code generation digest mismatch.');
            }
            const indexed = JSON.parse(data);
            if (indexed.fingerprint !== initialization.fingerprint || indexed.generation !== initialization.generation) {
                throw new Error('V2 Code generation identity mismatch.');
            }
            const staged = store.stage({ [FILE]: data }, previousSlot);
            store.publish(staged);
            active = staged.id;
        } else if (digest(current) !== initialization.artifactSha256) {
            throw new Error('Restored V2 Code generation digest mismatch.');
        }
        publicationMs = performance.now() - publicationStarted;
    } catch (error) {
        await worker.close().catch(() => {});
        throw error;
    }
    return Object.freeze({
        initialization: { ...initialization, startupMs: startup, artifactLoadMs, artifactIntegrityMs, publicationMs,
            authorizationMs, roundTripMs: performance.now() - started,
            mode: current ? 'restored' : 'indexed' },
        async retrieve(project, commit, request) {
            if (querying) throw Object.assign(new Error('V2 Code already has an active request.'), { code: 'ERR_KNOWLEDGE_WORKER_BUSY' });
            querying = true;
            authorizationMs = 0;
            generationMs = 0;
            const start = performance.now();
            try {
                const result = await worker.code('retrieve', project, commit, request);
                if (!activeChecked() || result.retrieval.repo !== repository || result.retrieval.commit !== commit
                    || result.retrieval.index_generation !== initialization.generation) {
                    throw new Error('V2 Code evidence generation mismatch.');
                }
                return { ...result, authorizationMs, generationMs, roundTripMs: performance.now() - start };
            } finally {
                querying = false;
            }
        },
        async graph(project, commit, request) {
            if (querying) throw Object.assign(new Error('V2 Code already has an active request.'), { code: 'ERR_KNOWLEDGE_WORKER_BUSY' });
            querying = true;
            try {
                const result = await worker.code('graph', project, commit, request);
                if (store.activeGeneration() !== active || result.revision !== commit) {
                    throw new Error('V2 Code graph generation mismatch.');
                }
                return result;
            } finally { querying = false; }
        },
        close: () => worker.close(),
    });
}
