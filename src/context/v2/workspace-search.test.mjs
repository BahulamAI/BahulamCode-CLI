import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { searchWorkspace, WORKSPACE_SEARCH_BUDGET } from './workspace-search.mjs';
import { PinnedWordPiece } from './node/tokenizer.mjs';
import { projectDir } from '../../core/paths.mjs';

/**
 * V2 Text is backed by Node's built-in `node:sqlite`, which only exists from
 * Node 22.21. On an older runtime every retrieval here would throw
 * ERR_KNOWLEDGE_ENGINE_UNAVAILABLE — a missing platform capability, not a
 * defect in this code — so the affected cases skip with that reason instead of
 * reporting a failure. The Code path does not need SQLite and still runs.
 */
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

function fixture(t) {
    const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-working-test-')));
    const root = path.join(temp, 'source'), oldHome = process.env.BAHULAM_HOME;
    fs.mkdirSync(root); process.env.BAHULAM_HOME = path.join(temp, 'home');
    t.after(() => { if (oldHome === undefined) delete process.env.BAHULAM_HOME; else process.env.BAHULAM_HOME = oldHome;
        fs.rmSync(temp, { recursive: true, force: true }); });
    const write = (file, content) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), content); };
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { root, temp, write, git };
}

test('working Text sees edits, new files, renames and deletion without changing the source Git index', { skip: sqliteSkip }, async t => {
    const f = fixture(t);
    f.git('init', '-q'); f.write('guide.md', '# Sandbox\nOriginal OpenSandbox configuration.\n');
    f.git('add', '.'); f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
    const head = f.git('rev-parse', 'HEAD'), index = fs.readFileSync(path.join(f.root, '.git/index'));
    f.write('guide.md', '# Sandbox\nUpdated OpenSandbox local configuration.\n');
    f.write('new.md', '# New\nOpenSandbox untracked content.\n');
    const beforeStatus = f.git('status', '--porcelain');
    const result = await searchWorkspace(f.root, { query: 'OpenSandbox' });
    assert.equal(result.route, 'text'); assert.match(result.output, /Updated OpenSandbox/);
    assert.ok(result.evidence.some(e => e.path === 'new.md'));
    assert.equal(result.snapshot, (await searchWorkspace(f.root, { query: 'OpenSandbox' })).snapshot);
    assert.notEqual(result.snapshot, head); assert.equal(JSON.parse(result.output).source, 'working-files');
    assert.equal(f.git('status', '--porcelain'), beforeStatus); assert.deepEqual(fs.readFileSync(path.join(f.root, '.git/index')), index);
    fs.renameSync(path.join(f.root, 'new.md'), path.join(f.root, 'renamed.md'));
    fs.unlinkSync(path.join(f.root, 'guide.md'));
    const next = await searchWorkspace(f.root, { query: 'OpenSandbox' });
    assert.notEqual(next.snapshot, result.snapshot);
    assert.ok(next.evidence.length); assert.ok(next.evidence.every(e => e.path === 'renamed.md'));
    assert.equal(f.git('rev-parse', 'HEAD'), head);
});

test('standalone Markdown search respects ignores, path scope, instruction exclusions and symlinks', { skip: sqliteSkip }, async t => {
    const f = fixture(t);
    f.write('.gitignore', 'ignored.md\n');
    f.write('ignored.md', '# Secret\nOpenSandbox ignored.\n');
    f.write('.env.local', 'PASSWORD=OpenSandbox');
    f.write('AGENTS.md', '# Rules\nOpenSandbox instructions.\n');
    f.write('secrets/config.md', '# Credentials\nOpenSandbox password.\n');
    f.write('allowed/guide.md', '# Allowed\nOpenSandbox evidence.\n');
    f.write('other.md', '# Other\nOpenSandbox elsewhere.\n');
    fs.writeFileSync(path.join(f.temp, 'outside.md'), 'OpenSandbox outside root');
    fs.symlinkSync(path.join(f.temp, 'outside.md'), path.join(f.root, 'link.md'));
    const result = await searchWorkspace(f.root, { query: 'OpenSandbox', path: 'allowed', include: '*.md' });
    assert.ok(result.evidence.length); assert.ok(result.evidence.every(e => e.path === 'allowed/guide.md'));
    const all = await searchWorkspace(f.root, { query: 'OpenSandbox' });
    assert.deepEqual([...new Set(all.evidence.map(e => e.path))].sort(), ['allowed/guide.md', 'other.md']);
    assert.equal(fs.existsSync(path.join(f.root, '.git')), false);
    await assert.rejects(searchWorkspace(f.root, { query: 'OpenSandbox', path: '../' }), /inside the registered project/);
    const exact = await searchWorkspace(f.root, { module: 'text', selector: { path: 'allowed/guide.md', line: 2 } });
    assert.equal(exact.evidence[0].start, 1); assert.equal(exact.evidence[0].end, 2);
});

test('large fenced Markdown stays bounded and delivered ranges never overlap', { skip: sqliteSkip }, async t => {
    const f = fixture(t);
    f.write('large.md', '# Large code example\n```js\nconst OUTBOX = [];\n' + 'OpenSandbox microVM orchestrator example\n'.repeat(500) + '```\n# Small evidence\nOpenSandbox requires healthy dependencies.\n');
    f.write('other.md', '# Tasks\n' + 'microVM orchestrator receives scoped tasks.\n'.repeat(80));
    const result = await searchWorkspace(f.root, { query: 'microVM orchestrator', tokenBudget: 900 });
    assert.ok(result.evidence.length); assert.ok(result.evidenceTokens <= 900);
    assert.equal(new PinnedWordPiece().count(result.output), result.evidenceTokens);
    assert.ok(result.omitted > 0); assert.ok(result.evidence.every(e => e.end - e.start < 100));
    const keys = result.evidence.flatMap(e => Array.from({ length: e.end - e.start + 1 }, (_, i) => `${e.path}:${e.start + i}`));
    assert.equal(keys.length, new Set(keys).size);
});

test('V2 Code navigation sees working changes and does not modify V1 artifacts', async t => {
    const f = fixture(t);
    f.write('value.ts', 'export function workingValue() { return 42; }\n');
    f.write('main.ts', "import { workingValue } from './value';\nexport const result = workingValue();\n");
    const legacy = path.join(projectDir(f.root), 'index'); fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'bm25.json'), 'legacy-marker');
    const result = await searchWorkspace(f.root, { query: 'workingValue', symbol: 'workingValue', kind: 'definition' });
    assert.equal(result.route, 'code'); assert.ok(result.evidence.length); assert.match(result.output, /return 42/);
    f.write('value.ts', 'export function workingValue() { return 73; }\n');
    const next = await searchWorkspace(f.root, { query: 'workingValue', symbol: 'workingValue', kind: 'definition' });
    assert.match(next.output, /return 73/); assert.notEqual(next.snapshot, result.snapshot);
    assert.ok(next.evidenceTokens <= WORKSPACE_SEARCH_BUDGET);
    assert.equal(fs.readFileSync(path.join(legacy, 'bm25.json'), 'utf8'), 'legacy-marker');
});

test('default search tool routes documents through V2 and retains editing, explicit V1 and project scope', { skip: sqliteSkip }, async t => {
    const f = fixture(t);
    const { createToolExecutor } = await import('../../core/tool-executor.mjs');
    const { ProjectRegistry } = await import('../../tools/project-overview.mjs');
    const { searchEngine } = await import('../search-engine.mjs');
    const { LocalAgent } = await import('../../core/local-agent.mjs');
    const previousAuto = process.env.BAHULAM_SKIP_AUTO_REGISTER, previousEngine = process.env.BAHULAM_SEARCH_ENGINE;
    process.env.BAHULAM_SKIP_AUTO_REGISTER = 'true'; delete process.env.BAHULAM_SEARCH_ENGINE;
    t.after(() => {
        if (previousAuto === undefined) delete process.env.BAHULAM_SKIP_AUTO_REGISTER; else process.env.BAHULAM_SKIP_AUTO_REGISTER = previousAuto;
        if (previousEngine === undefined) delete process.env.BAHULAM_SEARCH_ENGINE; else process.env.BAHULAM_SEARCH_ENGINE = previousEngine;
    });
    f.write('guide.md', '# Sandbox\nOpenSandbox working documentation.\n');
    const registry = new ProjectRegistry(), { resource } = await registry.register(f.root, { bypassProjectMarkers: true, deferIndex: true });
    const executor = createToolExecutor({ projectRegistry: registry });
    assert.equal(searchEngine(), 'v2');
    const initial = await executor.execute('search_code', { query: 'OpenSandbox', project_id: resource.project_id });
    assert.equal(initial.success, true, initial.output); assert.equal(initial._method, 'v2-text');
    assert.ok(executor.listTools().includes('write_file'));
    const agent = new LocalAgent({ apiKey: 'test', toolExecutor: executor, cwd: f.root });
    assert.ok(agent._buildToolDefs().some(t => t.name === 'search_project_context'));
    assert.ok(agent._buildToolDefs().some(t => t.name === 'write_file'));
    f.write('main.ts', 'export const currentMarker = 42;\n');
    const [code, text] = await Promise.all([
        executor.execute('search_code', { query: 'currentMarker', project_id: resource.project_id }),
        executor.execute('search_project_context', { query: 'OpenSandbox', project_id: resource.project_id }),
    ]);
    assert.equal(code.success, true, code.output); assert.equal(code._method, 'v2-code');
    assert.equal(text.success, true, text.output); assert.equal(text._method, 'v2-text');
    const exact = await executor.execute('search_project_context', { path: 'guide.md', line: 2, project_id: resource.project_id });
    assert.equal(exact.success, true, exact.output); assert.match(exact.output, /OpenSandbox/);
    assert.equal((await executor.execute('search_code', { query: 'OpenSandbox', project_id: 'unknown' })).success, false);
    assert.equal((await executor.execute('search_code', { query: 'OpenSandbox', path: '../', project_id: resource.project_id })).success, false);
    const legacy = await executor.execute('search_code', { query: 'OpenSandbox', engine: 'v1', project_id: resource.project_id });
    assert.equal(legacy.success, true, legacy.output); assert.match(legacy.output, /Related code \(BM25\)/);
});
