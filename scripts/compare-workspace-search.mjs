import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createToolExecutor } from '../src/core/tool-executor.mjs';
import { ProjectRegistry } from '../src/tools/project-overview.mjs';
import { PinnedWordPiece } from '../src/context/v2/node/tokenizer.mjs';

const root = fs.realpathSync.native(path.resolve(process.argv[2]));
const destination = process.argv[3] && path.resolve(process.argv[3]);
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'v2-workspace-live-')));
const oldHome = process.env.BAHULAM_HOME, oldAuto = process.env.BAHULAM_SKIP_AUTO_REGISTER;
process.env.BAHULAM_HOME = home; process.env.BAHULAM_SKIP_AUTO_REGISTER = 'true';
try {
    const registry = new ProjectRegistry();
    const registered = await registry.register(root, { bypassProjectMarkers: true, deferIndex: true });
    const executor = createToolExecutor({ projectRegistry: registry }), tokenizer = new PinnedWordPiece();
    const results = [];
    for (const query of ['OpenSandbox', 'microVM orchestrator']) {
        const row = { query };
        for (const engine of ['v1', 'v2']) {
            const started = performance.now();
            const result = await executor.execute('search_code', { project_id: registered.resource.project_id, query, engine });
            assert.equal(result.success, true, result.output);
            row[engine] = { method: result._method, tokens: tokenizer.count(result.output), outputLines: result.output.split('\n').length,
                elapsedMs: +(performance.now() - started).toFixed(2) };
            if (engine === 'v2') {
                const body = JSON.parse(result.output), ranges = body.evidence.map(({ path, start, end }) => ({ path, start, end }));
                const lines = ranges.flatMap(r => Array.from({ length: r.end - r.start + 1 }, (_, i) => `${r.path}:${r.start + i}`));
                Object.assign(row.v2, { source: body.source, snapshot: body.snapshot, route: body.route, status: body.status,
                    omitted: body.omitted, budget: result.tokenBudget, sourceLines: lines.length, duplicateSourceLines: lines.length - new Set(lines).size, ranges });
                assert.ok(row.v2.tokens <= result.tokenBudget); assert.equal(row.v2.duplicateSourceLines, 0);
            }
        }
        results.push(row);
    }
    const report = { root, methodology: 'Actual search_code tool, same working directory and queries, isolated index home. V1 retains its unbounded output; V2 uses a 3000 pinned-WordPiece-token limit including metadata. V2 output is JSON, so compare evidence source lines and tokens, not serialized line count.',
        limitation: 'Retrieval-only comparison. No model answer-quality or provider-billed cost measurement.', results };
    const json = JSON.stringify(report, null, 2) + '\n';
    if (destination) fs.writeFileSync(destination, json);
    process.stdout.write(json);
} finally {
    if (oldHome === undefined) delete process.env.BAHULAM_HOME; else process.env.BAHULAM_HOME = oldHome;
    if (oldAuto === undefined) delete process.env.BAHULAM_SKIP_AUTO_REGISTER; else process.env.BAHULAM_SKIP_AUTO_REGISTER = oldAuto;
    fs.rmSync(home, { recursive: true, force: true });
}
