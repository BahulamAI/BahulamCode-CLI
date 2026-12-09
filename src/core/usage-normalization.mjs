/**
 * Normalize provider/gateway usage into the npm agent's canonical shape.
 *
 * Providers use prompt_tokens/completion_tokens, Anthropic-style callers use
 * input_tokens/output_tokens, and remote complete events use total_* fields.
 * Keeping this conversion here prevents each runtime mode from drifting.
 */
export function normalizeUsage(usage) {
    if (!usage) return null;

    const input = usage.input_tokens
        ?? usage.total_input_tokens
        ?? usage.prompt_tokens
        ?? 0;
    const output = usage.output_tokens
        ?? usage.total_output_tokens
        ?? usage.completion_tokens
        ?? 0;
    const promptDetails = usage.prompt_tokens_details || {};

    return {
        ...(Number.isFinite(usage.cost) && usage.cost >= 0 ? { cost: usage.cost } : {}),
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: usage.cache_read_input_tokens
            ?? usage.cache_read_tokens
            ?? usage.prompt_cache_hit_tokens
            ?? promptDetails.cached_tokens
            ?? promptDetails.prompt_cache_hit_tokens
            ?? 0,
        cache_creation_input_tokens: usage.cache_creation_input_tokens
            ?? usage.cache_creation_tokens
            ?? usage.prompt_cache_miss_tokens
            ?? promptDetails.cache_write_tokens
            ?? promptDetails.prompt_cache_miss_tokens
            ?? 0,
    };
}

/** Gateway prompt_tokens include cached tokens. Separate provider cache counts
 * cannot establish that denominator without an inclusive prompt total. */
export function gatewayCacheUsage(usage) {
    const details = usage?.prompt_tokens_details;
    const read = usage?.cache_read_input_tokens ?? usage?.cache_read_tokens ?? usage?.prompt_cache_hit_tokens
        ?? details?.cached_tokens ?? details?.prompt_cache_hit_tokens;
    const write = usage?.cache_creation_input_tokens ?? usage?.cache_creation_tokens ?? usage?.cache_write_input_tokens
        ?? details?.cache_write_tokens ?? details?.cache_creation_input_tokens ?? details?.cache_creation_tokens;
    const count = value => Number.isFinite(value) && value >= 0 ? value : null;
    const prompt = count(usage?.prompt_tokens);
    const separateInput = usage?.input_tokens != null || usage?.total_input_tokens != null;
    return { read: count(read), write: count(write),
        prompt: !separateInput && count(read) !== null && prompt > 0 && read <= prompt ? prompt : null };
}
