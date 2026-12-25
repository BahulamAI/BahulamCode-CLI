import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCodeAdmission, createTextAdmission } from '../src/context/v2/admission.mjs';
import { openV2Code } from '../src/context/v2/code.mjs';
import { openV2Text } from '../src/context/v2/text.mjs';
import { canonical } from '../src/context/v2/node/common.mjs';
import { acquireCode } from '../src/context/v2/node/source.mjs';
import { compileSnapshot } from '../src/context/v2/node/compile.mjs';
const python = process.env.BAHULAM_V2_REFERENCE_PYTHON;
if (!python)
    throw new Error('Set BAHULAM_V2_REFERENCE_PYTHON to the development reference interpreter with tokenizers==0.21.4.');
const projectRoot = fs.realpathSync.native(path.resolve(process.argv[2] ?? process.cwd()));
const revision = execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), repository = path.basename(projectRoot);
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-live-parity-'))), oldHome = process.env.BAHULAM_HOME;
process.env.BAHULAM_HOME = temp;
const authorize = g => g.projectRoot === projectRoot && g.revision === revision;
const queries = [
    { query: 'ContextRetriever BM25 index graph symbols', strategy: 'field-bm25' },
    { query: 'generation store revision publication evidence authorization', strategy: 'focused' },
    { query: 'A2A delegated project context evidence synthesis', strategy: 'focused' },
    { query: 'createProjectRetriever', symbol: 'createProjectRetriever', kind: 'reference', strategy: 'navigation' },
    { query: 'GraphIndexer imports importers source files', strategy: 'focused' },
].map(q => ({ ...q, byteBudget: 12000, tokenBudget: 3000, delivery: true }));
const runOracle = (mode, identity, cases, graphs = []) => JSON.parse(execFileSync(python, [fileURLToPath(new URL('./v2-reference-oracle.py', import.meta.url))], {
    input: JSON.stringify({ mode, identity, projectRoot, repository, node: process.execPath, queries: cases, graphs }), encoding: 'utf8', maxBuffer: 130 * 1024 * 1024, timeout: 180000,
}));
let code, text;
try {
    const admission = createCodeAdmission({ projectRoot, revision, authorize });
    const graphs = [{ operation: 'imports', file: 'src/context/knowledge-engine.mjs', offset: 0 }];
    console.error('Comparing original V2 Code against the Node port...');
    const original = runOracle('code', admission.identity, queries, graphs);
    const { snapshot } = acquireCode(projectRoot, revision, repository), compiler = await compileSnapshot(snapshot);
    const report = { revision, repository, referencePython: execFileSync(python, ['--version'], { encoding: 'utf8' }).trim(),
        code: { fingerprint: snapshot.fingerprint === original.fingerprint, chunks: canonical(snapshot.chunks) === canonical(original.chunks),
            compiler: canonical(compiler) === canonical(original.compiler), queries: [] }, text: { queries: [] } };
    if (!report.code.compiler) {
        report.code.compilerDifferences = Object.keys(original.compiler).filter(k => canonical(compiler[k]) !== canonical(original.compiler[k]));
        const originalSymbols = new Set(original.compiler.symbols.map(canonical)), nodeSymbols = new Set(compiler.symbols.map(canonical));
        report.code.symbolDifferenceSample = compiler.symbols.filter(s => !originalSymbols.has(canonical(s))).slice(0, 5);
        report.code.originalSymbolDifferenceSample = original.compiler.symbols.filter(s => !nodeSymbols.has(canonical(s))).slice(0, 5);
    }
    code = await openV2Code({ admission, projectRoot, revision, repository });
    for (let i = 0; i < queries.length; i++) {
        const current = await code.retrieve(projectRoot, revision, queries[i]), expected = original.results[i];
        report.code.queries.push({ query: queries[i].query, equal: Object.keys(expected).every(k => canonical(current[k]) === canonical(expected[k])),
            differingFields: Object.keys(expected).filter(k => canonical(current[k]) !== canonical(expected[k])),
            originalTokens: expected.deliveryTokens, nodeTokens: current.deliveryTokens, groups: current.deliverySummary.selectedGroups });
    }
    report.code.graph = canonical(await code.graph(projectRoot, revision, graphs[0])) === canonical(original.graph[0]);
    console.error('Comparing original V2 Text against the Node port...');
    const textQueries = [...['bm25', 'fts5'].map(strategy => ({ query: 'workbench local managed agent', strategy, limit: 20, tokenBudget: 3000, application: true })),
        { strategy: 'fts-exact', selector: { path: 'README.md', line: 1 }, limit: 20, tokenBudget: 3000, application: true }];
    const textAdmission = createTextAdmission({ projectRoot, revision, authorize }), textOriginal = runOracle('text', textAdmission.identity, textQueries);
    const built = await openV2Text({ projectRoot, revision, repository, authorize, operation: 'index' });
    report.text.fingerprint = built.initialization.fingerprint === textOriginal.metadata.fingerprint;
    text = await openV2Text({ projectRoot, revision, repository, authorize, operation: 'retrieve' });
    for (let i = 0; i < textQueries.length; i++) {
        const current = await text.retrieve(projectRoot, revision, textQueries[i]), expected = textOriginal.results[i];
        report.text.queries.push({ route: current.route, equal: Object.keys(expected).every(k => canonical(current[k]) === canonical(expected[k])),
            differingFields: Object.keys(expected).filter(k => canonical(current[k]) !== canonical(expected[k])), originalTokens: expected.tokens, nodeTokens: current.tokens });
    }
    report.passed = report.code.fingerprint && report.code.chunks && report.code.compiler && report.code.graph && report.text.fingerprint
        && [...report.code.queries, ...report.text.queries].every(q => q.equal);
    const json = JSON.stringify(report, null, 2) + '\n';
    if (process.argv[3])
        fs.writeFileSync(path.resolve(process.argv[3]), json);
    process.stdout.write(json);
    if (!report.passed)
        process.exitCode = 1;
}
finally {
    await code?.close();
    await text?.close();
    if (oldHome === undefined)
        delete process.env.BAHULAM_HOME;
    else
        process.env.BAHULAM_HOME = oldHome;
    fs.rmSync(temp, { recursive: true, force: true });
}
