import { selectedProviderKey } from '../auth/provider-keys.mjs';

export function assertByokTransport(url) {
  const parsed = new URL(url);
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return;
  throw new Error('BYOK requires HTTPS or a localhost gateway.');
}

/** Select the gateway endpoint already resolved by the caller's route choice. */
export function gatewayChatCompletionsUrl(baseUrl, { route = 'platform', provider = null } = {}) {
  let base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('Bahulam Gateway URL is not configured.');
  if (!base.endsWith('/v1')) base += '/v1';
  if (route !== 'byok') return `${base}/chat/completions`;
  const selected = String(provider || '').trim().toLowerCase();
  if (!['nvidia', 'deepseek'].includes(selected)) {
    throw new Error('Select a supported BYOK provider before calling Bahulam Gateway.');
  }
  return `${base}/providers/${selected}/chat/completions`;
}

/** Resolve only after an explicit BYOK route was selected. Never serialize the key. */
export function byokHeaders(route, { fromEnv = false, provider = null, home, env } = {}) {
  if (route !== 'byok') return {};
  const selected = selectedProviderKey({ fromEnv, provider, home, env });
  if (!selected) throw new Error('No selected provider key. Run /connect or use --key-from-env.');
  return {
    'X-Bahulam-Byok-Key': selected.key,
    'X-Bahulam-Byok-Provider': selected.provider,
    'X-Bahulam-Model-Route': 'byok',
  };
}
