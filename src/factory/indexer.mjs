import fs from 'node:fs';
import path from 'node:path';
import { ContextRetriever } from '../context/retriever.mjs';
import { projectDir, indexDir, projectHash } from '../core/paths.mjs';

/**
 * Step 4 (PRD-122 rev 3): build the deterministic repository retrieval stack
 * and the per-project knowledge envelope. No kg-store mirror in v1 — local
 * BM25 + graph index only (PRD-123 §8.1 parity moves to v2).
 */
export async function buildProjectIndex(project, { force = false } = {}) {
    const root = path.resolve(project);
    if (!fs.existsSync(root)) throw new Error(`project root not found: ${root}`);

    const hash = projectHash(root);
    const index = indexDir(root);
    const artifacts = ['bm25.json', 'chunks.json', 'symbols.json', 'graph.json'];
    const upToDate = !force && artifacts.every(f => fs.existsSync(path.join(index, f)));

    let stats;
    if (upToDate) {
        stats = { fileCount: 0, chunkCount: 0, symbolCount: 0, edgeCount: 0, skipped: true };
        process.stderr.write(`  ✓ index up to date (${hash}) — use --force to rebuild\n`);
    } else {
        const retriever = new ContextRetriever(root);
        stats = await retriever.buildIndex();
        stats.skipped = false;
        process.stderr.write(`  ✓ built index ${hash}: ${stats.fileCount} files, ${stats.chunkCount} chunks, ${stats.symbolCount} symbols, ${stats.edgeCount} edges\n`);
    }

    // Per-project knowledge envelope: skills/, agents/, memory.md
    const base = projectDir(root);
    fs.mkdirSync(path.join(base, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(base, 'agents'), { recursive: true });
    const memoryPath = path.join(base, 'memory.md');
    if (!fs.existsSync(memoryPath)) {
        fs.writeFileSync(memoryPath, `# Project memory — ${root}\n\n`, { mode: 0o600 });
    }

    // Manifest (evidence)
    const manifest = {
        schema: '1.0',
        project: root,
        hash,
        indexedAt: new Date().toISOString(),
        stats,
        envelope: { skillsDir: 'skills/', agentsDir: 'agents/', memory: 'memory.md' },
    };
    const manifestPath = path.join(base, 'manifest.json');
    const tmp = `${manifestPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, manifestPath);

    return { root, hash, index, manifestPath, stats };
}