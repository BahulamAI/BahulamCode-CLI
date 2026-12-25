import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { ContextRetriever } from '../src/context/retriever.mjs';
import { createCodeAdmission } from '../src/context/v2/admission.mjs';
import { openV2Code } from '../src/context/v2/code.mjs';
import { tree, blobs } from '../src/context/v2/node/source.mjs';
import { safePath, canonical } from '../src/context/v2/node/common.mjs';
import { PinnedWordPiece } from '../src/context/v2/node/tokenizer.mjs';
const projectRoot = fs.realpathSync.native(path.resolve(process.argv[2] ?? process.cwd()));
const revision = execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-v1-v2-'))), oldHome = process.env.BAHULAM_HOME;
const cliHome = path.join(temporary, 'home'), snapshotRoot = path.join(temporary, 'source');
fs.mkdirSync(cliHome);
fs.mkdirSync(snapshotRoot);
process.env.BAHULAM_HOME = cliHome;
let v2;
try {
    // Materialize verified regular Git blobs; never run checkout filters or hooks.
    const entries = tree(projectRoot, revision).filter(e => ['100644', '100755'].includes(e.mode) && safePath(e.file));
    const contents = blobs(projectRoot, entries).output;
    for (const e of entries) {
        const destination = path.join(snapshotRoot, ...e.file.split('/'));
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, contents[e.oid]);
    }
    const v1 = new ContextRetriever(snapshotRoot), tokenizer = new PinnedWordPiece();
    const t1 = performance.now();
    await v1.buildIndex();
    const v1IndexMs = performance.now() - t1;
    const admission = createCodeAdmission({ projectRoot, revision, authorize: g => g.projectRoot === projectRoot && g.revision === revision });
    const t2 = performance.now();
    v2 = await openV2Code({ admission, projectRoot, revision, repository: path.basename(projectRoot) });
    const v2IndexMs = performance.now() - t2;
    const queries = ['ContextRetriever BM25 index graph symbols', 'createProjectRetriever knowledge engine default V1 V2',
        'generation store revision publication evidence authorization', 'A2A delegated project context evidence synthesis', 'GraphIndexer imports importers source files'];
    const results = [];
    const budget = 3000;
    for (const query of queries) {
        const start = performance.now(), rows = v1.retrieve(query, 20), selected = [];
        for (const row of rows) {
            const entry = { id: row.id, text: row.text };
            if (tokenizer.count(canonical([...selected, entry])) <= budget)
                selected.push(entry);
        }
        const v1Ms = performance.now() - start;
        const nextStart = performance.now(), result = await v2.retrieve(projectRoot, revision, { query, strategy: 'focused', byteBudget: 12000, tokenBudget: budget, delivery: true });
        results.push({ query, v1: { tokens: tokenizer.count(canonical(selected)), selectedChunks: selected.length, elapsedMs: +v1Ms.toFixed(2), top: selected.slice(0, 5).map(r => r.id) },
            v2: { tokens: result.deliveryTokens, selectedGroups: result.deliverySummary.selectedGroups, elapsedMs: +(performance.now() - nextStart).toFixed(2),
                status: result.deliverySummary.status, top: result.retrieval.groups.slice(0, 5).map(g => g.citations[0].path) } });
    }
    const report = { revision, repository: path.basename(projectRoot), tokenBudget: budget, tokenizer: tokenizer.identity,
        methodology: 'Same committed source and tokenizer budget. V1 BM25 chunks receive benchmark-only whole-chunk packing; V2 uses its original focused ranking and evidence packing. Each engine retains its native source admission rules.',
        limitation: 'Retrieval comparison only; no LLM answer-quality or billed-token comparison.',
        indexingMs: { v1: +v1IndexMs.toFixed(2), v2: +v2IndexMs.toFixed(2) }, results };
    const json = JSON.stringify(report, null, 2) + '\n';
    if (process.argv[3])
        fs.writeFileSync(path.resolve(process.argv[3]), json);
    process.stdout.write(json);
}
finally {
    await v2?.close();
    if (oldHome === undefined)
        delete process.env.BAHULAM_HOME;
    else
        process.env.BAHULAM_HOME = oldHome;
    fs.rmSync(temporary, { recursive: true, force: true });
}
