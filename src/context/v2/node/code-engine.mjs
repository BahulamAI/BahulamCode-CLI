import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createGenerationStore } from '../generation-store.mjs';
import { canonical, key, fail, safePath } from './common.mjs';
import { acquireCode } from './source.mjs';
import { compileSnapshot } from './compile.mjs';
import { Code } from './code-ranking.mjs';
import { compact, allocateDelivery } from './code-packing.mjs';
import { PinnedWordPiece } from './tokenizer.mjs';
const BUILD = key('original-v2-node-v1', ...['common.mjs', 'source.mjs', 'compiler.cjs', 'compile.mjs', 'code-ranking.mjs',
    'code-packing.mjs', 'tokenizer.mjs', 'code-engine.mjs', 'assets/casefold.json'].map(file => fs.readFileSync(new URL(file, import.meta.url), 'utf8')));
const ORIGINAL_BUILD = '8375b6ef1de3e9472cacf39f74847a465b7b1afe78e3c41137317493eea30774';
export async function openV2Code({ admission, projectRoot, revision, repository, previous, oracleProjection, tools }) {
    admission.verifyRetrieval(projectRoot, revision);
    if (typeof repository !== 'string' || !repository.trim() || repository.length > 512)
        throw fail('A repository label is required.');
    const tokenizer = new PinnedWordPiece(tools?.tokenizer), start = performance.now();
    const projection = oracleProjection?.fingerprint ?? null;
    const storeFor = (grant, pin) => createGenerationStore({ admission: grant, projectRoot, revision: pin, requiredArtifacts: ['code.json'],
        verifySource: (identity, entries) => {
            const data = JSON.parse(entries['code.json']);
            return Object.keys(identity).every(k => data.identity?.[k] === identity[k]) && data.repository === repository
                && [BUILD, ORIGINAL_BUILD].includes(data.build) && (data.projection ?? null) === projection && data.blobs && ['symbols', 'sites', 'edges'].every(k => Array.isArray(data.compiler?.[k]));
        } });
    const store = storeFor(admission, revision);
    let active, prior;
    try {
        active = store.readActive();
    }
    catch (error) {
        if (!['ERR_KNOWLEDGE_INDEX_UNAVAILABLE', 'ERR_KNOWLEDGE_INDEX_REVISION'].includes(error.code))
            throw error;
    }
    if (!active)
        admission.verifyIndex(projectRoot, revision);
    const predecessor = active ? undefined : store.predecessor();
    if (active)
        prior = JSON.parse(active.artifacts['code.json']);
    else if (previous)
        prior = JSON.parse(storeFor(previous.admission, previous.revision).read()['code.json']);
    const acquired = acquireCode(projectRoot, revision, repository, prior?.blobs, oracleProjection), snapshot = acquired.snapshot;
    const compiler = active ? prior.compiler : await compileSnapshot(snapshot), code = new Code(snapshot, compiler);
    if (active && (prior.fingerprint !== snapshot.fingerprint || prior.generation !== code.generation))
        throw fail('Restored V2 source or generation differs from its committed evidence.', 'INTEGRITY');
    const mode = active ? 'restored' : 'indexed';
    if (!active) {
        const artifact = { identity: admission.identity, repository, fingerprint: snapshot.fingerprint, generation: code.generation,
            compiler, blobs: snapshot.blobs, build: BUILD, projection };
        const staged = store.stage({ 'code.json': Buffer.from(canonical(artifact)) }, predecessor);
        store.publish(staged);
        active = { id: staged.id };
    }
    let closed = false, busy = false;
    function check(project, commit) {
        if (closed)
            throw fail('V2 Code session is closed.', 'UNAVAILABLE');
        admission.verifyRetrieval(project, commit);
        if (store.activeGeneration() !== active.id)
            throw fail('The active V2 Code generation changed.', 'CONFLICT');
    }
    return Object.freeze({
        initialization: { mode, revision, fingerprint: snapshot.fingerprint, generation: code.generation, publication: active.id,
            reusedBlobs: acquired.reusedBlobs, newBlobs: acquired.newBlobs, engineMs: performance.now() - start, runtime: 'node', tokenizer: tokenizer.identity },
        async retrieve(project, commit, request) {
            check(project, commit);
            if (busy)
                throw fail('V2 Code already has an active request.', 'BUSY');
            busy = true;
            try {
                const r = { strategy: 'focused', byteBudget: 12000, ...request };
                const allowed = new Set(['query', 'strategy', 'byteBudget', 'tokenBudget', 'symbol', 'kind', 'path', 'delivery']);
                if (!request || Object.keys(r).some(k => !allowed.has(k)) || !['field-bm25', 'focused', 'navigation'].includes(r.strategy)
                    || !Number.isSafeInteger(r.byteBudget) || r.byteBudget < 2 || r.byteBudget > 100000
                    || ['symbol', 'kind', 'path'].some(k => r[k] !== undefined && (typeof r[k] !== 'string' || r[k].length > 2000))
                    || (r.delivery !== undefined && typeof r.delivery !== 'boolean')
                    || (r.tokenBudget !== undefined && (!Number.isSafeInteger(r.tokenBudget) || r.tokenBudget < 0 || r.tokenBudget > 100000)))
                    throw fail('Invalid V2 Code request.');
                const began = performance.now(), retrieval = code.retrieve(r.query, { ...r, budget: r.byteBudget });
                const retrieved = performance.now(), packed = compact(retrieval, snapshot, r.byteBudget);
                const wireTokens = tokenizer.count(canonical(packed));
                let delivery = {};
                if (r.delivery && r.tokenBudget !== undefined)
                    delivery = allocateDelivery(packed, retrieval.actual_strategy, revision, r.tokenBudget, tokenizer);
                else if (r.delivery) {
                    const records = packed.compact_context.map(item => Object.fromEntries(['path', 'commit', 'start_line', 'end_line', 'blob_oid', 'sha256', 'text'].map(k => [k, packed.provenance_registry[item.id][k]])));
                    const text = ['Knowledge Engine V2 committed evidence', 'Revision ' + revision, 'Strategy ' + retrieval.actual_strategy,
                        'Disposition ' + (retrieval.fallback_reason || retrieval.status), canonical(records)].join('\n');
                    delivery = { deliveryText: text, deliveryTokens: tokenizer.count(text) };
                }
                if (r.tokenBudget !== undefined && (delivery.deliveryTokens ?? wireTokens) > r.tokenBudget)
                    throw fail('V2 evidence exceeds the token budget.', 'BUDGET');
                const packedAt = performance.now();
                check(project, commit);
                return { retrieval, packed, packed_wire_tokens: wireTokens, ...delivery, engineMs: retrieved - began, packingMs: packedAt - retrieved,
                    roundTripMs: performance.now() - began };
            }
            finally {
                busy = false;
            }
        },
        async graph(project, commit, request) {
            check(project, commit);
            if (!request || Object.keys(request).sort().join() !== 'file,offset,operation' || !['imports', 'importers'].includes(request.operation)
                || !safePath(request.file) || !Number.isSafeInteger(request.offset) || request.offset < 0)
                throw fail('Invalid V2 graph request.');
            if (!Object.hasOwn(snapshot.files, request.file))
                throw fail('File is outside the committed Code corpus.', 'UNAVAILABLE');
            const field = request.operation === 'imports' ? 'file' : 'target_file', sites = compiler.sites.filter(row => row.kind === 'import' && row[field] === request.file);
            const results = sites.slice(request.offset, request.offset + 50).map(row => ({ file: row.file, line: row.line, target: row.target_file,
                edge_type: 'import', status: 'resolved', citation: snapshot.cite(row.file, row.line, row.line) }));
            check(project, commit);
            return { revision, total: sites.length, results, next_offset: request.offset + 50 < sites.length ? request.offset + 50 : null };
        },
        close() { closed = true; },
    });
}
