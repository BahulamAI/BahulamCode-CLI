import { ContextRetriever } from './retriever.mjs';
import { activeCodeRun, ownerCodeRetriever } from './v2/owner-run.mjs';
import { openV2Text } from './v2/text.mjs';

export const DEFAULT_KNOWLEDGE_ENGINE_VERSION = 'v1';

// Explicit owner selection keeps Text and Code retrieval independently scoped.
export function openTextProjectContext(projectRoot, { version, ...options } = {}) {
    if (version !== 'v2') {
        throw Object.assign(new Error('Project Context Text requires an explicit V2 selection.'), {
            code: 'ERR_KNOWLEDGE_ENGINE_UNSUPPORTED',
        });
    }
    return openV2Text({ ...options, projectRoot });
}

export function createProjectRetriever(projectRoot, version = DEFAULT_KNOWLEDGE_ENGINE_VERSION) {
    const owner = activeCodeRun();
    if (owner && (arguments.length < 2 || version === 'v2')) return ownerCodeRetriever(projectRoot, owner);
    if (version === 'v1' && !owner) return new ContextRetriever(projectRoot);
    if (version === 'v1') {
        throw Object.assign(new Error('V1 is unavailable within an explicitly selected V2 run.'), {
            code: 'ERR_KNOWLEDGE_ENGINE_UNAVAILABLE',
        });
    }

    if (version === 'v2') {
        throw Object.assign(new Error('Knowledge Engine v2 is unavailable.'), {
            code: 'ERR_KNOWLEDGE_ENGINE_UNAVAILABLE',
        });
    }

    throw Object.assign(new Error('Unsupported Knowledge Engine version.'), {
        code: 'ERR_KNOWLEDGE_ENGINE_UNSUPPORTED',
    });
}
