import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ContextRetriever } from '../src/context/retriever.mjs';
import { buildProjectIndex } from '../src/factory/indexer.mjs';
import { listIndexedGraphs, loadGraphJson } from '../src/graph/adapter.mjs';
import { indexDir, projectDir, projectHash } from '../src/core/paths.mjs';
import {
    knowledgeIndexPath, linkV1Index, prepareV1IndexPath, unlinkV1Index,
} from '../src/core/index-storage.mjs';

const run = promisify(execFile);
const storageModule = new URL('../src/core/index-storage.mjs', import.meta.url).href;

test('V1 legacy reuse, one writable store, graph discovery, version isolation and rollback', async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-storage-'));
    const previousHome = process.env.BAHULAM_HOME;
    process.env.BAHULAM_HOME = path.join(fixture, 'home');
    try {
        const project = path.join(fixture, 'project');
        fs.mkdirSync(project);
        fs.writeFileSync(path.join(project, 'main.js'), 'export function retryTask() { return 3; }');
        const base = projectDir(project);
        const legacy = path.join(base, 'index');
        const canonical = knowledgeIndexPath(base, 'v1');
        assert.equal(path.basename(base), projectHash(project));
        assert.equal(indexDir(project), legacy);
        assert.ok(!fs.existsSync(base), 'read resolution performs no migration');

        // A directory already present at the old CLI path must remain usable.
        fs.mkdirSync(legacy, { recursive: true });
        assert.equal((await buildProjectIndex(project)).index, legacy);
        fs.writeFileSync(path.join(legacy, 'project-resource.json'),
            JSON.stringify({ root: project, name: 'checkout' }));
        const artifacts = fs.readdirSync(legacy);
        const contents = artifacts.map(file => fs.readFileSync(path.join(legacy, file)));
        assert.ok(new ContextRetriever(project).loadIndex());
        assert.equal(listIndexedGraphs()[0].name, 'checkout');
        assert.ok(!fs.existsSync(canonical));
        assert.equal(linkV1Index(base), canonical);
        assert.equal(indexDir(project), canonical);
        assert.equal(linkV1Index(base), canonical);
        assert.deepEqual(artifacts.map(file => fs.readFileSync(path.join(canonical, file))), contents);
        assert.ok(new ContextRetriever(project).loadIndex());
        const reuse = await buildProjectIndex(project);
        assert.ok(reuse.stats.skipped);
        assert.equal(reuse.index, canonical);
        assert.equal(listIndexedGraphs()[0].root, project);
        assert.deepEqual(loadGraphJson(project), JSON.parse(fs.readFileSync(path.join(legacy, 'graph.json'))));

        fs.writeFileSync(path.join(canonical, 'shared'), 'written by updated CLI');
        assert.equal(fs.readFileSync(path.join(legacy, 'shared'), 'utf8'), 'written by updated CLI');
        fs.writeFileSync(path.join(legacy, 'shared'), 'written by older CLI');
        assert.equal(fs.readFileSync(path.join(canonical, 'shared'), 'utf8'), 'written by older CLI');
        const code = knowledgeIndexPath(base, 'v2', 'code');
        const docs = knowledgeIndexPath(base, 'v2', 'text', 'project-context');
        assert.equal(code, path.join(base, 'indexes', 'v2', 'code'));
        assert.equal(docs, path.join(base, 'indexes', 'v2', 'text', 'project-context'));
        for (const directory of [code, docs]) fs.mkdirSync(directory, { recursive: true });
        assert.equal(unlinkV1Index(base), legacy);
        assert.ok(!fs.existsSync(canonical));
        assert.equal(indexDir(project), legacy);
        assert.equal(unlinkV1Index(base), legacy);
        assert.ok(new ContextRetriever(project).loadIndex());
        assert.deepEqual(artifacts.map(file => fs.readFileSync(path.join(legacy, file))), contents);
        assert.ok(fs.statSync(code).isDirectory() && fs.statSync(docs).isDirectory());

        // A conflicting directory or redirected alias must never be replaced.
        fs.mkdirSync(canonical);
        assert.throws(() => linkV1Index(base), /Unexpected V1 index storage entry/);
        assert.throws(() => unlinkV1Index(base), /Unexpected V1 index storage entry/);
        fs.rmdirSync(canonical);
        fs.symlinkSync(code, canonical, process.platform === 'win32' ? 'junction' : 'dir');
        assert.throws(() => indexDir(project), /Unexpected V1 index storage entry/);
        assert.throws(() => unlinkV1Index(base), /Unexpected V1 index storage entry/);
    } finally {
        if (previousHome === undefined) delete process.env.BAHULAM_HOME;
        else process.env.BAHULAM_HOME = previousHome;
        fs.rmSync(fixture, { recursive: true, force: true });
    }
});

test('fresh persistence and concurrent publication use one directory', async () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-storage-race-'));
    try {
        const base = path.join(fixture, 'storage');
        const canonical = knowledgeIndexPath(base, 'v1');
        const legacy = path.join(base, 'index');
        const fresh = prepareV1IndexPath(path.join(fixture, 'fresh'));
        assert.equal(fresh, knowledgeIndexPath(path.join(fixture, 'fresh'), 'v1'));
        fs.mkdirSync(legacy, { recursive: true });
        const abandoned = path.join(base, 'indexes', '.v1-link-interrupted');
        fs.mkdirSync(abandoned, { recursive: true });
        assert.equal(prepareV1IndexPath(base), legacy);
        const publishers = Array.from({ length: 8 }, () => run(process.execPath, [
            '--input-type=module', '-e',
            `import { linkV1Index } from ${JSON.stringify(storageModule)}; console.log(linkV1Index(process.argv[1]));`,
            base,
        ]));
        const writers = [canonical, legacy].map((directory, index) => run(process.execPath, [
            '-e', 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], process.argv[2]);',
            path.join(directory, `writer-${index}`), String(index),
        ]));
        // Only the legacy path is guaranteed to be present during publication.
        const settled = await Promise.allSettled([...publishers, ...writers]);
        for (const result of settled.slice(0, 8)) {
            assert.equal(result.status, 'fulfilled', result.reason?.message);
            assert.equal(result.value.stdout.trim(), canonical);
        }
        assert.equal(settled[9].status, 'fulfilled');
        assert.equal(fs.readFileSync(path.join(canonical, 'writer-1'), 'utf8'), '1');
        if (settled[8].status === 'rejected') {
            assert.match(settled[8].reason.stderr, /ENOENT/);
            fs.writeFileSync(path.join(canonical, 'writer-0'), '0');
        }
        assert.equal(fs.readFileSync(path.join(legacy, 'writer-0'), 'utf8'), '0');
        assert.ok(fs.statSync(abandoned).isDirectory());
    } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
    }
});
