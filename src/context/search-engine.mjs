// Search rollout is independent of V1's existing graph/index APIs.
export const DEFAULT_SEARCH_ENGINE = 'v2';
export function searchEngine(requested = process.env.BAHULAM_SEARCH_ENGINE ?? DEFAULT_SEARCH_ENGINE) {
    if (!['v1', 'v2'].includes(requested)) throw new Error('Search engine must be v1 or v2.');
    return requested;
}
