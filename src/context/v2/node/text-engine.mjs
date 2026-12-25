import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createTextAdmission } from '../admission.mjs';
import { createGenerationStore } from '../generation-store.mjs';
import { canonical, sha, safePath, fail } from './common.mjs';
import { TextIndex, collectText, changes } from './text-index.mjs';
import { PinnedWordPiece } from './tokenizer.mjs';
const MODULE = 'text-project-context', DATABASE = 'text.sqlite3', METADATA = 'text.json';
function validMetadata(metadata, identity, repository) {
    const { fingerprint, ...body } = metadata;
    return metadata.module === MODULE && metadata.repository === repository && metadata.retrieval === 'stage-a-bm25-fts5-exact-v1'
        && metadata.chunking === 'project-markdown-v1' && Object.keys(identity).every(k => metadata.identity?.[k] === identity[k]) && fingerprint === sha(canonical(body));
}
export async function openV2Text({ projectRoot, revision, repository, authorize, operation, previousRevision, tools }) {
    if (!['index', 'retrieve'].includes(operation) || (previousRevision !== undefined && operation !== 'index') || typeof repository !== 'string' || !repository.trim() || repository !== repository.trim() || repository.length > 512)
        throw fail('Choose an explicit Text indexing or retrieval operation.');
    const started = performance.now(), admission = createTextAdmission({ projectRoot, revision, authorize });
    if (operation === 'index')
        admission.verifyIndex(projectRoot, revision);
    else
        admission.verifyRetrieval(projectRoot, revision);
    const tokenizer = new PinnedWordPiece(tools?.tokenizer);
    const storeFor = (grant, pin) => createGenerationStore({ admission: grant, projectRoot, revision: pin, requiredArtifacts: [DATABASE, METADATA],
        verifySource: (identity, entries) => validMetadata(JSON.parse(entries[METADATA]), identity, repository) && entries[DATABASE].subarray(0, 16).equals(Buffer.from('SQLite format 3\0')) });
    const store = storeFor(admission, revision), active = operation === 'retrieve' ? store.readActive() : undefined;
    const predecessor = operation === 'index' ? store.predecessor() : undefined;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-v2-text-'));
    const relative = path.relative(projectRoot, fs.realpathSync.native(temp));
    if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
        fs.rmSync(temp, { recursive: true, force: true });
        throw fail('Text temporary storage must be outside the admitted project.', 'CONFIG');
    }
    let index, closed = false, busy = false;
    const cleanup = () => { if (closed)
        return; closed = true; try {
        index?.close();
    }
    finally {
        fs.rmSync(temp, { recursive: true, force: true });
    } };
    const partition = ['local-v2', admission.identity.projectHash, MODULE];
    try {
        let metadata, reuse = { documents: 0, spans: 0, encoded_spans: 0 }, diff, publication;
        const database = path.join(temp, DATABASE);
        if (operation === 'index') {
            const current = collectText(projectRoot, revision, repository);
            let previous = new Map(), priorStore, prior;
            if (previousRevision !== undefined) {
                const grant = createTextAdmission({ projectRoot, revision: previousRevision, authorize });
                priorStore = storeFor(grant, previousRevision);
                prior = priorStore.readActive();
                if (prior.id !== predecessor)
                    throw fail('Previous Text generation changed.', 'CONFLICT');
                const priorPath = path.join(temp, 'prior.sqlite3');
                fs.writeFileSync(priorPath, prior.artifacts[DATABASE]);
                const priorIndex = new TextIndex(priorPath, partition, repository, { readOnly: true });
                try {
                    previous = priorIndex.verifySources(projectRoot, previousRevision, JSON.parse(prior.artifacts[METADATA]));
                }
                finally {
                    priorIndex.close();
                }
            }
            index = new TextIndex(database, partition, repository);
            reuse = index.build(current.sources, previous);
            metadata = { module: MODULE, identity: admission.identity, repository, retrieval: 'stage-a-bm25-fts5-exact-v1', chunking: 'project-markdown-v1', documents: current.inventory, excluded: current.excluded };
            metadata.fingerprint = sha(canonical(metadata));
            index.verifySources(projectRoot, revision, metadata);
            diff = changes(previous, current.sources);
            index.close();
            index = undefined;
            if (['-wal', '-shm', '-journal'].some(s => fs.existsSync(database + s)))
                throw fail('Sealed Text database has sidecars.', 'INTEGRITY');
            if (priorStore && priorStore.activeGeneration() !== prior.id)
                throw fail('Previous Text generation changed during indexing.', 'CONFLICT');
            const artifacts = { [DATABASE]: fs.readFileSync(database), [METADATA]: Buffer.from(canonical(metadata)) };
            const staged = store.stage(artifacts, predecessor);
            store.publish(staged);
            publication = staged.id;
            const initialization = { module: MODULE, mode: 'indexed', generation: publication, fingerprint: metadata.fingerprint, documents: current.sources.size, reuse, changes: diff,
                excluded: current.excluded, databaseSha256: sha(artifacts[DATABASE]), metadataSha256: sha(artifacts[METADATA]), engineMs: performance.now() - started, runtime: 'node', tokenizer: tokenizer.identity };
            cleanup();
            return { initialization, close: cleanup };
        }
        fs.writeFileSync(database, active.artifacts[DATABASE], { mode: 0o600 });
        metadata = JSON.parse(active.artifacts[METADATA]);
        index = new TextIndex(database, partition, repository, { readOnly: true });
        const sources = index.verifySources(projectRoot, revision, metadata);
        diff = changes(sources, sources);
        function check(project, commit) {
            if (closed)
                throw fail('Text session is closed.', 'UNAVAILABLE');
            admission.verifyRetrieval(project, commit);
            if (store.activeGeneration() !== active.id)
                throw fail('Active Text generation changed.', 'CONFLICT');
        }
        check(projectRoot, revision);
        return Object.freeze({
            initialization: { module: MODULE, mode: 'restored', generation: active.id, fingerprint: metadata.fingerprint, documents: sources.size,
                reuse, changes: diff, excluded: metadata.excluded, engineMs: performance.now() - started, runtime: 'node', tokenizer: tokenizer.identity },
            async retrieve(project, commit, request) {
                check(project, commit);
                if (busy)
                    throw fail('Text session already has a request.', 'BUSY');
                busy = true;
                try {
                    const r = { strategy: 'fts-exact', limit: 20, tokenBudget: 4096, ...request };
                    const allowed = new Set(['query', 'strategy', 'selector', 'authority', 'limit', 'tokenBudget', 'application']);
                    if (!request || Object.keys(r).some(k => !allowed.has(k)) || typeof (r.query ?? '') !== 'string' || (r.query ?? '').length > 2000
                        || !['bm25', 'fts5', 'fts-exact'].includes(r.strategy) || !Number.isSafeInteger(r.limit) || r.limit < 1 || r.limit > 20
                        || !Number.isSafeInteger(r.tokenBudget) || r.tokenBudget < 0 || r.tokenBudget > 4096
                        || (r.application !== undefined && typeof r.application !== 'boolean')
                        || (r.authority !== undefined && (typeof r.authority !== 'string' || !r.authority.trim() || r.authority !== r.authority.trim() || /[\x00-\x1f]/.test(r.authority))))
                        throw fail('Invalid Text retrieval request.');
                    if (r.selector !== undefined && r.selector !== null) {
                        if (typeof r.selector !== 'object' || Object.keys(r.selector).sort().join() !== 'line,path' || !safePath(r.selector.path)
                            || !Number.isSafeInteger(r.selector.line) || r.selector.line < 1 || r.strategy !== 'fts-exact')
                            throw fail('Invalid exact Text selector.');
                    }
                    else if (!r.query?.trim())
                        throw fail('Supply a Text query or exact selector.');
                    const began = performance.now(), observed = index.retrieve({ ...r, revision }), retrieved = performance.now();
                    const prepare = selected => {
                        const value = r.application ? { module: MODULE, revision, evidence: selected.map((cite, i) => ({ id: `E${String(i + 1).padStart(3, '0')}`, path: cite.path, section: cite.heading,
                                lines: [cite.start, cite.end], text: cite.text, ...(Object.keys(metadata.documents[cite.path].declared).length ? { declared: metadata.documents[cite.path].declared } : {}) })) }
                            : selected.map((cite, i) => ({ id: `E${String(i + 1).padStart(3, '0')}`, text: cite.text }));
                        const context = canonical(value);
                        return { context, tokens: tokenizer.count(context) };
                    };
                    const selected = [], omitted = [];
                    let delivery = prepare([]);
                    if (delivery.tokens > r.tokenBudget)
                        throw fail('Text evidence envelope exceeds token budget.', 'BUDGET');
                    for (const cite of observed.citations) {
                        const trial = prepare([...selected, cite]);
                        if (trial.context.length <= 100000 && trial.tokens <= r.tokenBudget) {
                            selected.push(cite);
                            delivery = trial;
                        }
                        else
                            omitted.push(cite.id);
                    }
                    const citations = selected.map(cite => ({ ...cite, declared: metadata.documents[cite.path].declared }));
                    const status = omitted.length ? (selected.length ? 'partial' : 'budget_limited') : (selected.length ? 'delivered' : 'empty');
                    const packedAt = performance.now();
                    check(project, commit);
                    return { module: MODULE, revision, fingerprint: metadata.fingerprint, route: observed.route, status,
                        candidates: observed.citations.map(c => ({ id: c.id, path: c.path, start: c.start, end: c.end })), citations, omitted, ...delivery,
                        engineMs: retrieved - began, packingMs: packedAt - retrieved, roundTripMs: performance.now() - began };
                }
                finally {
                    busy = false;
                }
            },
            close: cleanup,
        });
    }
    catch (error) {
        cleanup();
        throw error;
    }
}
