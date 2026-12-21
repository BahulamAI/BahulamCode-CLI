import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodeAdmission } from './admission.mjs';
import { openV2Code } from './code.mjs';
import { openV2Text } from './text.mjs';

const ownerRuns = new AsyncLocalStorage();
const textRuns = new AsyncLocalStorage();
const tools = new Set(['search_code', 'query_code_graph', 'get_project_overview']);

export function activeCodeRun() { return ownerRuns.getStore(); }
export function activeTextRun() { return textRuns.getStore(); }
export function v2ToolAllowed(name) { return tools.has(name); }

export function v2Unsupported(message) {
    return Object.assign(new Error(message), { code: 'ERR_KNOWLEDGE_ENGINE_UNAVAILABLE' });
}

function readOwnerProfile(profilePath) {
    if (!path.isAbsolute(profilePath ?? '') || profilePath !== realpathSync.native(profilePath)
        || !lstatSync(profilePath).isFile() || lstatSync(profilePath).size > 16384) {
        throw v2Unsupported('Explicit V2 requires a trusted canonical local owner profile.');
    }
    const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
    const { projectRoot, repository } = profile;
    if (profile.version !== 'v2' || typeof repository !== 'string' || !repository.trim()
        || typeof projectRoot !== 'string'
        || (path.relative(projectRoot, profilePath).split(path.sep)[0] !== '..'
            && !path.isAbsolute(path.relative(projectRoot, profilePath)))
        || realpathSync.native(process.cwd()) !== projectRoot) {
        throw v2Unsupported('V2 requires the profile outside the canonical admitted current project.');
    }
    const entry = realpathSync.native(fileURLToPath(new URL('../../../worker/knowledge_v2_worker/__main__.py', import.meta.url)));
    if (profile.script !== entry) throw v2Unsupported('V2 requires the installed CLI worker entry point.');
    return profile;
}

export async function withOwnerTextRun(profilePath, operation, callback) {
    const profile = readOwnerProfile(profilePath);
    const { projectRoot, revision, previousRevision, operations } = profile;
    if (profile.module !== 'text-project-context' || !Array.isArray(operations)
        || operations.some(item => !['index', 'retrieve'].includes(item)) || !operations.includes(operation)) {
        throw v2Unsupported('The trusted profile must explicitly grant this Text Project Context operation.');
    }
    const authorize = ({ projectRoot: root, revision: pin, operation: granted }) =>
        root === projectRoot && operations.includes(granted)
        && (pin === revision || (operation === 'index' && granted === 'retrieve' && pin === previousRevision));
    const session = await openV2Text({ projectRoot, revision, repository: profile.repository,
        interpreter: profile.interpreter, tools: profile.tools, runtimeDirectory: profile.runtimeDirectory,
        expectedBuild: profile.expectedBuild, operation, authorize,
        previousRevision: operation === 'index' ? previousRevision : undefined });
    try {
        return await textRuns.run({ projectRoot, revision, session, retrieve: query =>
            session.retrieve(projectRoot, revision, { query, application: true }) }, callback);
    } finally {
        await session.close?.();
    }
}

export async function withOwnerCodeRun(profilePath, callback) {
    const profile = readOwnerProfile(profilePath);
    if (profile.module !== undefined && profile.module !== 'code') {
        throw v2Unsupported('The trusted profile does not select Code.');
    }
    const { projectRoot, revision, repository } = profile;
    const admission = createCodeAdmission({ projectRoot, revision, authorize: ({ projectRoot: root, revision: pin }) =>
        root === projectRoot && pin === revision });
    let opened;
    const run = Object.freeze({
        version: 'v2', projectRoot, revision, repository,
        indexRoot: () => admission.indexLocation(projectRoot, revision, 'retrieve'),
        checkRoot(root) {
            if (root !== projectRoot) throw Object.assign(new Error('Project is outside this V2 owner grant.'),
                { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
        },
        worker() {
            opened ??= openV2Code({
                admission, projectRoot, revision, repository, interpreter: profile.interpreter,
                script: profile.script, expectedBuild: profile.expectedBuild,
                tools: profile.tools, runtimeDirectory: profile.runtimeDirectory,
            });
            return opened;
        },
    });
    try {
        return await ownerRuns.run(run, callback);
    } finally {
        if (opened) {
            const worker = await opened.catch(() => null);
            if (worker) await worker.close();
        }
    }
}

export function ownerCodeRetriever(root, run) {
    run.checkRoot(root);
    return Object.freeze({
        version: 'v2',
        revision: run.revision,
        async prepare() { return (await run.worker()).initialization; },
        async retrieve(query, options = {}) {
            const worker = await run.worker();
            return worker.retrieve(root, run.revision, {
                query, strategy: 'focused', byteBudget: 12000, ...options, tokenBudget: 4096, delivery: true,
            });
        },
        async graph(operation, file, offset) {
            return (await run.worker()).graph(root, run.revision, { operation, file, offset });
        },
    });
}

export function formatV2Evidence(result) {
    return result.deliveryText;
}
