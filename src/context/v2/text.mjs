/** Original V2 algorithms, loaded inside the CLI process only when V2 is selected. */
export async function openV2Text(options) {
    let engine;
    try { engine = await import('./node/text-engine.mjs'); }
    catch (error) {
        if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') {
            throw Object.assign(new Error('V2 Text requires Node with built-in SQLite enabled (validated on Node 22.21).'),
                { code: 'ERR_KNOWLEDGE_ENGINE_UNAVAILABLE', cause: error });
        }
        throw error;
    }
    return engine.openV2Text(options);
}
