import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodeAdmission, createTextAdmission } from '../admission.mjs';
import { openV2Code } from '../code.mjs';
import { openV2Text } from '../text.mjs';
import { PinnedWordPiece } from './tokenizer.mjs';
import { canonical } from './common.mjs';
import { acquireCode } from './source.mjs';
import { compileSnapshot } from './compile.mjs';
import { createGenerationStore } from '../generation-store.mjs';
import { indexDir } from '../../../core/paths.mjs';
const oraclePath = fileURLToPath(new URL('../../../../scripts/v2-reference-oracle.py', import.meta.url));
const python = process.env.BAHULAM_V2_REFERENCE_PYTHON;
const cliPath = fileURLToPath(new URL('../../../terminal/main.mjs', import.meta.url));
/** Node's built-in node:sqlite only exists from Node 22.21 (V2 Text needs it). */
const sqliteSkip = (() => {
    // process.getBuiltinModule returns a falsy value for an unknown or compiled-out
    // builtin (it does not throw), so both shapes must count as unavailable.
    try {
        return process.getBuiltinModule('node:sqlite') ? false
            : 'requires Node >=22.21 with built-in node:sqlite';
    } catch {
        return 'requires Node >=22.21 with built-in node:sqlite';
    }
})();

/** Skip when either the SQLite engine or the Python reference oracle is missing. */
const oracleSkip = sqliteSkip || !python;
const pythonSkip = !python;

function oracle(request) { return JSON.parse(execFileSync(python, [oraclePath], { input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 })); }
function fixture(t) {
    const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-port-test-'))), root = path.join(temp, 'repo'), home = path.join(temp, 'home');
    fs.mkdirSync(root);
    fs.mkdirSync(home);
    const oldHome = process.env.BAHULAM_HOME;
    process.env.BAHULAM_HOME = home;
    t.after(() => { if (oldHome === undefined)
        delete process.env.BAHULAM_HOME;
    else
        process.env.BAHULAM_HOME = oldHome; fs.rmSync(temp, { recursive: true, force: true }); });
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    fs.writeFileSync(path.join(root, 'price.ts'), 'export function applyDiscount(price: number) { return price * 0.9; }\n');
    fs.writeFileSync(path.join(root, 'main.ts'), "import {applyDiscount} from './price';\nexport function calculatePrice(price: number) { return applyDiscount(price); }\n");
    fs.writeFileSync(path.join(root, 'helpers.py'), '@decorator\nclass Service:\n    @property\n    def price(self):\n        return 1\n\nasync def invoice(value):\n    if value:\n        def nested():\n            return value\n    return value\n\nclass Other:\n    def method(self):\n        def inside():\n            pass\n');
    fs.writeFileSync(path.join(root, 'README.md'), '# Billing\n\nStatus: draft\n\nA discount is applied after tax calculation.\n\n## Payments\nThe final subtotal is stored before payment.\n\n```js\n# not a heading\n```\n');
    fs.writeFileSync(path.join(root, 'guide.markdown'), '# Tax Guide\nThe invoice uses calculatePrice before settlement.\n');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Secret project instructions\nnever include this in Text\n');
    fs.writeFileSync(path.join(root, 'unicode.txt'), '# Straße\r\nÉcole İstanbul ΣΟΣ 中文 invoicePrice.\r\n');
    fs.writeFileSync(path.join(root, 'unicode.ts'), 'export const priceÉ = 12;\n');
    fs.writeFileSync(path.join(root, 'long.ts'), Array.from({ length: 135 }, (_, i) => `export const invoiceAmount${i} = ${i};`).join('\n') + '\n');
    fs.writeFileSync(path.join(root, 'long.md'), '# Usage\n' + ('Invoice settlement and tax calculation.\n'.repeat(65)) + '\n~~~text\n# literal heading\n' + ('fenced text\n'.repeat(30)) + '~~~\n## Final\nPayment settled.\n');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    const revision = git('rev-parse', 'HEAD'), repository = 'fixture/port';
    let granted = true;
    const authorize = ({ projectRoot, revision: pin }) => granted && projectRoot === root && pin === revision;
    return { root, revision, repository, authorize, git, home, revoke: () => { granted = false; } };
}
test('CLI indexes and retrieves V2 with profiles that contain no worker configuration', { skip: sqliteSkip }, async (t) => {
    const f = fixture(t), profileDir = path.dirname(f.root);
    const base = { version: 'v2', projectRoot: f.root, repository: f.repository, revision: f.revision };
    const codeProfile = path.join(profileDir, 'code-profile.json'), textProfile = path.join(profileDir, 'text-profile.json');
    fs.writeFileSync(codeProfile, JSON.stringify({ ...base, module: 'code' }));
    fs.writeFileSync(textProfile, JSON.stringify({ ...base, module: 'text-project-context', operations: ['index', 'retrieve'] }));
    const invoke = args => JSON.parse(execFileSync(process.execPath, [cliPath, ...args], { cwd: f.root, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] }));
    const code = invoke(['--knowledge-v2-profile', codeProfile, 'workbench', 'code-index']);
    assert.ok(JSON.stringify(code).includes(f.revision));
    assert.equal(invoke(['--knowledge-v2-text-profile', textProfile, 'text-index']).mode, 'indexed');
    const found = invoke(['--knowledge-v2-text-profile', textProfile, 'text-search', '--exact', 'README.md', '8']);
    assert.equal(found.route, 'exact');
    assert.equal(found.revision, f.revision);
    assert.equal(found.initialization.runtime, 'node');
});
const codeQueries = [
    { query: 'calculatePrice invoice discount', strategy: 'field-bm25', byteBudget: 12000, tokenBudget: 4096, delivery: true },
    { query: 'billing tax discount', strategy: 'focused', byteBudget: 12000, tokenBudget: 600, delivery: true },
    { query: 'applyDiscount', symbol: 'applyDiscount', kind: 'call', strategy: 'navigation', byteBudget: 12000, tokenBudget: 4096, delivery: true },
    { query: 'invoice', symbol: 'invoice', kind: 'definition', strategy: 'navigation', byteBudget: 12000, tokenBudget: 4096, delivery: true },
    { query: 'missingSymbol', symbol: 'missingSymbol', kind: 'definition', strategy: 'navigation', byteBudget: 12000, tokenBudget: 4096, delivery: true },
];
test('Node V2 preserves committed evidence, storage isolation, graph and revocation', { skip: sqliteSkip }, async (t) => {
    const f = fixture(t), admission = createCodeAdmission({ projectRoot: f.root, ...f });
    fs.mkdirSync(indexDir(f.root), { recursive: true });
    const marker = path.join(indexDir(f.root), 'v1-marker');
    fs.writeFileSync(marker, 'preserved');
    const engine = await openV2Code({ admission, projectRoot: f.root, ...f });
    t.after(() => engine.close());
    const result = await engine.retrieve(f.root, f.revision, codeQueries[2]);
    assert.ok(result.retrieval.groups.some(g => g.roles.includes('call')));
    assert.ok(result.deliveryTokens <= 4096);
    assert.ok(result.packed.provenance_registry.E001.blob_oid);
    const graph = await engine.graph(f.root, f.revision, { operation: 'imports', file: 'main.ts', offset: 0 });
    assert.equal(graph.results[0].target, 'price.ts');
    fs.writeFileSync(path.join(f.root, 'price.ts'), 'uncommitted content');
    assert.deepEqual((await engine.retrieve(f.root, f.revision, codeQueries[2])).retrieval, result.retrieval);
    const restored = await openV2Code({ admission, projectRoot: f.root, ...f });
    assert.equal(restored.initialization.mode, 'restored');
    restored.close();
    assert.equal(fs.readFileSync(marker, 'utf8'), 'preserved');
    f.revoke();
    await assert.rejects(engine.retrieve(f.root, f.revision, codeQueries[0]), { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
});
test('Node engines restore original V2 Code and Text generation artifacts', { skip: oracleSkip }, async (t) => {
    const f = fixture(t);
    for (const module of ['code', 'text']) {
        const admission = (module === 'code' ? createCodeAdmission : createTextAdmission)({ projectRoot: f.root, ...f });
        const reference = oracle({ mode: module, projectRoot: f.root, ...f, identity: admission.identity, node: process.execPath, queries: [], exportArtifacts: true });
        const artifacts = Object.fromEntries(Object.entries(reference.artifacts).map(([name, bytes]) => [name, Buffer.from(bytes, 'base64')]));
        const store = createGenerationStore({ admission, projectRoot: f.root, revision: f.revision, requiredArtifacts: Object.keys(artifacts), verifySource: () => true });
        store.publish(store.stage(artifacts));
        const engine = module === 'code' ? await openV2Code({ admission, projectRoot: f.root, ...f }) : await openV2Text({ projectRoot: f.root, ...f, operation: 'retrieve' });
        try {
            assert.equal(engine.initialization.mode, 'restored');
            const result = await engine.retrieve(f.root, f.revision, module === 'code' ? codeQueries[0] : { query: 'tax', strategy: 'fts5' });
            assert.ok(module === 'code' ? result.deliveryTokens : result.tokens);
        }
        finally {
            engine.close();
        }
    }
});
test('Text revision updates preserve original reuse and change classifications', { skip: sqliteSkip }, async (t) => {
    const f = fixture(t);
    await openV2Text({ projectRoot: f.root, ...f, operation: 'index' });
    fs.renameSync(path.join(f.root, 'unicode.txt'), path.join(f.root, 'renamed.txt'));
    fs.writeFileSync(path.join(f.root, 'guide.markdown'), '# Updated tax\nThe revised tax is applied before payment.\n');
    f.git('add', '.');
    f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'update');
    const next = f.git('rev-parse', 'HEAD');
    const authorize = g => g.projectRoot === f.root && [f.revision, next].includes(g.revision);
    const result = await openV2Text({ projectRoot: f.root, revision: next, repository: f.repository, authorize, operation: 'index', previousRevision: f.revision });
    assert.deepEqual(result.initialization.changes.renamed, [['unicode.txt', 'renamed.txt']]);
    assert.deepEqual(result.initialization.changes.modified, ['guide.markdown']);
    assert.ok(result.initialization.reuse.documents > 0);
    assert.ok(result.initialization.reuse.encoded_spans > 0);
});
test('Node Text uses original FTS5 and exact indexed spans, excludes instruction files', { skip: sqliteSkip }, async (t) => {
    const f = fixture(t);
    await openV2Text({ projectRoot: f.root, ...f, operation: 'index' });
    const engine = await openV2Text({ projectRoot: f.root, ...f, operation: 'retrieve' });
    t.after(() => engine.close());
    const exact = await engine.retrieve(f.root, f.revision, { selector: { path: 'README.md', line: 8 }, tokenBudget: 500 });
    assert.equal(exact.route, 'exact');
    assert.equal(exact.citations[0].start, 7);
    assert.equal(exact.citations[0].end, 12);
    const search = await engine.retrieve(f.root, f.revision, { query: 'discount tax', strategy: 'fts5' });
    assert.ok(search.citations.length);
    assert.ok(search.citations.every(c => c.path !== 'AGENTS.md'));
    assert.equal((await engine.retrieve(f.root, f.revision, { selector: { path: 'AGENTS.md', line: 1 } })).citations.length, 0);
});
test('Node tokenizer matches pinned Python Tokenizers IDs', { skip: oracleSkip }, () => {
    const texts = ['', 'hello world', 'invoicePrice snake_case Straße École İstanbul ΣΟΣ 中文', '[CLS]testing [MASK] [SEP]', 'a\u0000b\u0001c\ufffd d',
        '\r\n\t spaces \u00a0 and punctuation…💰', 'x'.repeat(101), 'こんにちは 世界', 'naïve e\u0301 café', 'é'.repeat(120)];
    for (const start of [0, 0x300, 0x370, 0x2000, 0xe000, 0xfe00, 0x10000, 0x20000])
        for (let i = 0; i < 96; i++)
            texts.push('a' + String.fromCodePoint(start + i) + 'b');
    const tokenizer = new PinnedWordPiece(), expected = oracle({ mode: 'tokenizer', texts });
    for (let i = 0; i < texts.length; i++)
        assert.deepEqual(tokenizer.encode(texts[i]), expected[i], JSON.stringify(texts[i]));
});
test('Node Code outputs match original V2 source, compiler, ranking, packing and graph', { skip: oracleSkip }, async (t) => {
    const f = fixture(t), admission = createCodeAdmission({ projectRoot: f.root, ...f }), graphs = [{ operation: 'imports', file: 'main.ts', offset: 0 }];
    const original = oracle({ mode: 'code', projectRoot: f.root, ...f, identity: admission.identity, node: process.execPath, queries: codeQueries, graphs });
    const { snapshot } = acquireCode(f.root, f.revision, f.repository);
    assert.equal(snapshot.fingerprint, original.fingerprint);
    assert.deepEqual(snapshot.chunks, original.chunks);
    assert.deepEqual(await compileSnapshot(snapshot), original.compiler);
    const engine = await openV2Code({ admission, projectRoot: f.root, ...f });
    t.after(() => engine.close());
    assert.equal(engine.initialization.generation, original.generation);
    for (let i = 0; i < codeQueries.length; i++) {
        const actual = await engine.retrieve(f.root, f.revision, codeQueries[i]);
        for (const key of Object.keys(original.results[i]))
            assert.deepEqual(actual[key], original.results[i][key], `${i}: ${key}`);
    }
    assert.deepEqual(await engine.graph(f.root, f.revision, graphs[0]), original.graph[0]);
});
test('Node Text matches original V2 BM25, FTS5, exact lookup, citations and delivery', { skip: oracleSkip }, async (t) => {
    const f = fixture(t), admission = createTextAdmission({ projectRoot: f.root, ...f });
    const queries = [...['bm25', 'fts5', 'fts-exact'].map(strategy => ({ query: 'tax calculatePrice invoice', strategy, limit: 20, tokenBudget: 4096, application: true })),
        { strategy: 'fts-exact', selector: { path: 'README.md', line: 8 }, limit: 20, tokenBudget: 4096 },
        { query: 'invoicePrice Straße', strategy: 'bm25', limit: 20, tokenBudget: 100, application: true }];
    const original = oracle({ mode: 'text', projectRoot: f.root, ...f, identity: admission.identity, queries });
    const built = await openV2Text({ projectRoot: f.root, ...f, operation: 'index' });
    assert.equal(built.initialization.fingerprint, original.metadata.fingerprint);
    const engine = await openV2Text({ projectRoot: f.root, ...f, operation: 'retrieve' });
    t.after(() => engine.close());
    for (let i = 0; i < queries.length; i++) {
        const actual = await engine.retrieve(f.root, f.revision, queries[i]);
        for (const key of Object.keys(original.results[i]))
            assert.deepEqual(actual[key], original.results[i][key], `${i}: ${key}`);
    }
});
