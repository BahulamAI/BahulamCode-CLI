import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCodeAdmission } from './admission.mjs';
import { createProjectRetriever } from '../knowledge-engine.mjs';

const setup = process.env.BAHULAM_TEST_CODE_PROFILE;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('qualified Code worker matches frozen oracle and publishes isolated generations',
    { skip: !setup, timeout: 180000 }, async () => {
        const { openV2Code } = await import('../../../worker/reference-code.mjs');
        const config = JSON.parse(fs.readFileSync(setup));
        const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-checkout-')));
        const projectRoot = fs.realpathSync.native(fs.mkdirSync(path.join(temp, 'repo'), { recursive: true }));
        const runtimeDirectory = fs.mkdirSync(path.join(temp, 'worker'), { recursive: true });
        process.env.BAHULAM_HOME = fs.realpathSync.native(fs.mkdirSync(path.join(temp, 'home'), { recursive: true }));
        const git = (...args) => execFileSync(config.tools.git, ['-C', projectRoot, ...args],
            { encoding: 'utf8', windowsHide: true }).trim();
        git('init', '-q');
        fs.cpSync(path.join(config.fixtureGit, 'objects'), path.join(projectRoot, '.git', 'objects'), { recursive: true });
        const { revision, cases } = JSON.parse(fs.readFileSync(config.oracle));
        const repository = 'fixture/checkout-ts';
        let granted = true;
        let observeRetrieval;
        const authorize = ({ projectRoot: root, operation }) => {
            if (operation === 'retrieve') observeRetrieval?.();
            return root === projectRoot && (granted || operation === 'index');
        };
        const admission = createCodeAdmission({ projectRoot, revision, authorize });
        const params = { ...config, projectRoot, runtimeDirectory, repository, revision, admission,
            expectedBuild: digest(fs.readFileSync(config.script)) };
        const legacy = createProjectRetriever(projectRoot);
        fs.mkdirSync(legacy.indexDir, { recursive: true });
        const legacyMarker = path.join(legacy.indexDir, 'v1-marker');
        fs.writeFileSync(legacyMarker, 'unchanged');
        assert.throws(() => createProjectRetriever(projectRoot, 'v2'), { code: 'ERR_KNOWLEDGE_ENGINE_UNAVAILABLE' });
        await assert.rejects(openV2Code({ ...params, requestMs: 1 }), { code: 'ERR_KNOWLEDGE_WORKER_TIMEOUT' });
        const worker = await openV2Code(params);
        const evidence = { cold: worker.initialization, exact: [], warm: [] };
        try {
            assert.equal(worker.initialization.mode, 'indexed');
            for (const [name, expected] of Object.entries(cases)) {
                const actual = await worker.retrieve(projectRoot, revision, {
                    query: expected.query, ...expected.options, byteBudget: 12000,
                });
                assert.deepEqual(actual.retrieval, expected.retrieval, name);
                assert.deepEqual(actual.packed, expected.packed, name);
                assert.equal(actual.packed_wire_tokens, expected.packed_wire_tokens, name);
                evidence.exact.push(name);
                evidence.warm.push({ name, engineMs: actual.engineMs, packingMs: actual.packingMs,
                    protocolMs: actual.protocolMs, roundTripMs: actual.roundTripMs });
            }
            const request = { query: 'Where is discountedTotal defined?', strategy: 'focused', byteBudget: 12000 };
            let checks = 0;
            observeRetrieval = () => { checks++; };
            await worker.retrieve(projectRoot, revision, request);
            assert.equal(checks, 2);
            observeRetrieval = () => { queueMicrotask(() => { granted = false; }); };
            await assert.rejects(worker.retrieve(projectRoot, revision, request),
                { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
            observeRetrieval = undefined;
            granted = true;
            await assert.rejects(worker.retrieve(projectRoot, revision, { ...request, tokenBudget: 1 }),
                { code: 'ERR_KNOWLEDGE_WORKER_BUDGET' });
            const bounded = await worker.retrieve(projectRoot, revision, { ...request, delivery: true, tokenBudget: 4096 });
            assert.ok(bounded.deliveryTokens <= 4096);
            assert.ok(bounded.deliverySummary.selectedGroups > 0);
            assert.match(bounded.deliveryText, /src\/pricing\/calculate.ts/);
            const typed = { query: cases.definition.query, ...cases.definition.options, byteBudget: 12000, delivery: true };
            const full = await worker.retrieve(projectRoot, revision, { ...typed, tokenBudget: 4096 });
            const limited = await worker.retrieve(projectRoot, revision, { ...typed, tokenBudget: full.deliveryTokens - 20 });
            assert.equal(limited.deliverySummary.status, 'budget_limited');
            assert.deepEqual(limited.deliverySummary.missingRoles, ['definition']);
            assert.ok(limited.deliveryTokens <= full.deliveryTokens - 20);
            await assert.rejects(worker.retrieve(temp, revision, request), { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
            await assert.rejects(worker.retrieve(projectRoot, '0'.repeat(40), request),
                { code: 'ERR_KNOWLEDGE_ENGINE_REVISION_MISMATCH' });
            granted = false;
            await assert.rejects(worker.retrieve(projectRoot, revision, request), { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
            granted = true;
        } finally { await worker.close(); }
        const restarted = await openV2Code(params);
        try {
            evidence.restart = restarted.initialization;
            assert.equal(restarted.initialization.mode, 'restored');
            assert.equal(restarted.initialization.newBlobs, 0);
            const expected = cases.definition;
            const actual = await restarted.retrieve(projectRoot, revision, {
                query: expected.query, ...expected.options, byteBudget: 12000,
            });
            assert.deepEqual(actual.retrieval, expected.retrieval);
        } finally { await restarted.close(); }
        git('read-tree', revision);
        fs.writeFileSync(path.join(projectRoot, 'incremental.ts'), 'export const incrementalProof = 123;\n');
        git('add', '--', 'incremental.ts');
        const next = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
            'commit-tree', git('write-tree'), '-p', revision, '-m', 'Synthetic incremental fixture');
        const nextAdmission = createCodeAdmission({ projectRoot, revision: next, authorize });
        const options = { ...params, admission: nextAdmission, revision: next, previous: { admission, revision } };
        await assert.rejects(openV2Code({ ...options, requestMs: 1 }), { code: 'ERR_KNOWLEDGE_WORKER_TIMEOUT' });
        const stillCurrent = await openV2Code(params);
        await stillCurrent.close();
        const incremental = await openV2Code(options);
        try {
            evidence.incremental = incremental.initialization;
            assert.ok(incremental.initialization.reusedBlobs > 0);
            assert.equal(incremental.initialization.newBlobs, 1);
            const result = await incremental.retrieve(projectRoot, next, {
                query: 'incrementalProof', strategy: 'navigation', symbol: 'incrementalProof', byteBudget: 12000,
            });
            assert.equal(result.retrieval.groups[0].citations[0].path, 'incremental.ts');
            assert.equal(result.retrieval.groups[0].citations[0].commit, next);
        } finally { await incremental.close(); }
        assert.equal(fs.readFileSync(legacyMarker, 'utf8'), 'unchanged');
        const root = nextAdmission.indexLocation(projectRoot, next, 'retrieve');
        evidence.storage = fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(file => file.isFile())
            .reduce((total, file) => total + fs.statSync(path.join(file.parentPath, file.name)).size, 0);
        fs.writeFileSync(config.results, JSON.stringify(evidence, null, 2) + '\n');
    });
