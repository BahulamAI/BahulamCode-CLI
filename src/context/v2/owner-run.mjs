import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodeAdmission, createCodeRetrievalAdmission } from './admission.mjs';
import { openV2Code } from './code.mjs';
import { openV2Text } from './text.mjs';

const ownerRuns = new AsyncLocalStorage();
const textRuns = new AsyncLocalStorage();
const tools = new Set(['search_code', 'query_code_graph', 'get_project_overview']);

export function activeCodeRun() { return ownerRuns.getStore(); }
export function activeTextRun() { return textRuns.getStore(); }
export function v2ToolAllowed(name, run = activeCodeRun()) {
    return tools.has(name) || (name === 'search_project_context' && Boolean(run?.agentRetrieval));
}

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

export async function withOwnerAgentRetrieval(profilePath, callback, expectedProfile) {
    const profile = readOwnerProfile(profilePath);
    if (profile.module !== 'agent-retrieval' || !Array.isArray(profile.operations)
        || profile.operations.length !== 2 || !profile.operations.includes('code:retrieve')
        || !profile.operations.includes('text:retrieve')) {
        throw v2Unsupported('The trusted profile must grant independent Code and Text retrieval.');
    }
    const approved = JSON.stringify(profile);
    if (expectedProfile !== undefined && expectedProfile !== approved) {
        throw v2Unsupported('The original worker owner grant has been revoked.');
    }
    const stillAuthorized = () => {
        try { return JSON.stringify(readOwnerProfile(profilePath)) === approved; }
        catch { return false; }
    };
    return runCode(profile, run => callback(run, approved), stillAuthorized);
}

export async function withOwnerCodeRun(profilePath, callback) {
    const profile = readOwnerProfile(profilePath);
    if (profile.module !== undefined && profile.module !== 'code') {
        throw v2Unsupported('The trusted profile does not select Code.');
    }
    return runCode(profile, callback);
}

async function runCode(profile, callback, stillAuthorized) {
    const { projectRoot, revision, repository } = profile;
    const agentRetrieval = Boolean(stillAuthorized);
    const authorize = ({ projectRoot: root, revision: pin, operation }) => root === projectRoot && pin === revision
        && (!agentRetrieval || (operation === 'retrieve' && stillAuthorized()));
    const admission = (agentRetrieval ? createCodeRetrievalAdmission : createCodeAdmission)({
        projectRoot, revision, authorize,
    });
    let opened;
    let textOpened;
    let remaining = 4096;
    let inFlight = false;
    const run = Object.freeze({
        version: 'v2', projectRoot, revision, repository, agentRetrieval,
        assertScope(scope = {}) {
            admission.verifyRetrieval(projectRoot, scope.revision ?? revision);
            if (scope.projectRoot !== undefined && scope.projectRoot !== projectRoot) {
                throw v2Unsupported('Project is outside the trusted retrieval grant.');
            }
        },
        async evidence(produce) {
            if (inFlight || remaining < 96) throw v2Unsupported('Retrieval context budget or request capacity exhausted.');
            inFlight = true;
            try {
                const result = await produce(Math.min(2048, remaining - 64));
                // Code and Text count their exact evidence. Other bounded JSON results
                // are charged conservatively by their UTF-8 wire size.
                const used = (result.evidenceTokens ?? Buffer.byteLength(JSON.stringify(result))) + 64;
                if (used > remaining) throw v2Unsupported('A complete result exceeds the remaining evidence budget.');
                admission.verifyRetrieval(projectRoot, revision);
                remaining -= used;
                return result;
            } finally { inFlight = false; }
        },
        async searchText(request, tokenBudget) {
            textOpened ??= openV2Text({ ...profile, operation: 'retrieve', authorize });
            return (await textOpened).retrieve(projectRoot, revision, { ...request, tokenBudget, application: true });
        },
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
        return await ownerRuns.run(run, callback, run);
    } finally {
        if (opened) {
            const worker = await opened.catch(() => null);
            if (worker) await worker.close();
        }
        if (textOpened) {
            const text = await textOpened.catch(() => null);
            if (text) await text.close();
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
                query, strategy: 'focused', byteBudget: 12000, ...options,
                tokenBudget: run.agentRetrieval ? options.tokenBudget ?? 4096 : 4096, delivery: true,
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
