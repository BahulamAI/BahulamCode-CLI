/** Original V2 algorithms, loaded inside the CLI process only when V2 is selected. */
export async function openV2Code(options) {
    const engine = await import('./node/code-engine.mjs');
    return engine.openV2Code(options);
}
