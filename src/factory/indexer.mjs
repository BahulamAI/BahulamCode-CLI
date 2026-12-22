import fs from 'node:fs';
import path from 'node:path';
import { createProjectRetriever } from '../context/knowledge-engine.mjs';
import { activeCodeRun, v2Unsupported } from '../context/v2/owner-run.mjs';
import { projectDir, indexDir, projectHash } from '../core/paths.mjs';

/** Build the local retrieval index and deterministic per-project knowledge envelope. */
export async function buildProjectIndex(project, { force = false } = {}) {
    const owner = activeCodeRun();
    if (owner) {
        owner.checkRoot(project);
        if (force) throw v2Unsupported('V2 force refresh is unavailable. Select a new admitted revision.');
        const prepared = await createProjectRetriever(project).prepare();
        return { root: project, hash: projectHash(project), index: owner.indexRoot(),
            stats: { skipped: prepared.mode === 'restored' }, sourceFingerprint: prepared.fingerprint,
            knowledge_engine: 'v2', revision: owner.revision };
    }
    const root = path.resolve(project);
    if (!fs.existsSync(root)) throw new Error(`project root not found: ${root}`);

    const hash = projectHash(root);
    const index = indexDir(root);
    const base = projectDir(root);
    const artifacts = ['bm25.json', 'chunks.json', 'symbols.json', 'graph.json'];
    const manifestPath = path.join(base, 'manifest.json');
    const retriever = createProjectRetriever(root);
    const sourceFingerprint = retriever.sourceFingerprint();
    const previous = readManifest(manifestPath);
    const upToDate = !force
        && artifacts.every(file => fs.existsSync(path.join(index, file)))
        && previous?.sourceFingerprint === sourceFingerprint;

    let stats;
    if (upToDate) {
        stats = previous.stats || { skipped: true };
        process.stderr.write(`  ✓ index up to date (${hash}) — use --force to rebuild\n`);
    } else {
        stats = await retriever.buildIndex();
        stats.skipped = false;
        process.stderr.write(`  ✓ built index ${hash}: ${stats.fileCount} files, ${stats.chunkCount} chunks, ${stats.symbolCount} symbols, ${stats.edgeCount} edges\n`);
    }

    syncKnowledgeEnvelope({ root, base });

    // Deliberately omit wall-clock timestamps: identical inputs produce the
    // same manifest, which makes factory setup repeatable and reviewable.
    const manifest = {
        schema: '1.1',
        project: root,
        hash,
        sourceFingerprint,
        indexArtifacts: artifacts,
        stats: upToDate ? { ...stats, skipped: true } : stats,
        envelope: {
            skillsDir: 'skills/',
            agentsDir: 'agents/',
            memory: 'memory.md',
            pluginPins: 'plugin-pins.json',
        },
    };
    if (!upToDate || !fs.existsSync(manifestPath)) writeJsonAtomically(manifestPath, manifest);

    return { root, hash, index: indexDir(root), manifestPath, stats: manifest.stats, sourceFingerprint };
}

function readManifest(file) {
    if (!fs.existsSync(file)) return null;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return null; }
}

function syncKnowledgeEnvelope({ root, base }) {
    const skillsDir = path.join(base, 'skills');
    const agentsDir = path.join(base, 'agents');
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });

    const memoryPath = path.join(base, 'memory.md');
    if (!fs.existsSync(memoryPath)) {
        fs.writeFileSync(memoryPath, `# Project memory — ${root}\n\n`, { mode: 0o600 });
    }

    const projectAgentDir = path.join(root, '.bahulam', 'agents');
    if (fs.existsSync(projectAgentDir)) {
        for (const entry of fs.readdirSync(projectAgentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isFile() || !['.json', '.yaml', '.yml', '.md'].includes(path.extname(entry.name))) continue;
            const source = path.join(projectAgentDir, entry.name);
            const target = path.join(agentsDir, entry.name);
            // The project envelope mirrors definitions without overwriting any
            // user-edited copy already in Bahulam home.
            if (!fs.existsSync(target)) fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        }
    }

    const skillsSources = [path.join(root, '.agents', 'skills'), path.join(root, '.bahulam', 'skills')];
    for (const sourceDir of skillsSources) {
        if (!fs.existsSync(sourceDir)) continue;
        copyTreeIfAbsent(sourceDir, skillsDir);
    }

    const pinsFile = path.join(root, '.bahulam', 'factory', 'config.json');
    const pins = fs.existsSync(pinsFile)
        ? safeReadJson(pinsFile)?.plugin_pins || []
        : [];
    const envelopePinsPath = path.join(base, 'plugin-pins.json');
    if (!fs.existsSync(envelopePinsPath)) writeJsonAtomically(envelopePinsPath, { schema: '1.0', pins });
}

function copyTreeIfAbsent(source, target) {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const from = path.join(source, entry.name);
        const to = path.join(target, entry.name);
        if (fs.existsSync(to)) continue;
        if (entry.isDirectory()) copyTreeIfAbsent(from, to);
        else if (entry.isFile()) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    }
}

function safeReadJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return null; }
}

function writeJsonAtomically(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
}
