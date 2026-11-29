/**
 * Build the CLI BYOK provider-secrets payload for a session.
 *
 * These are the user's own keys held in the local CLI config / env — they are
 * sent to the backend per-request and are NEVER persisted server-side. Web
 * secrets (user_secrets) are a separate store and are untouched.
 *
 * Shape returned is provider-keyed: { nvidia: "nvapi-..." }.
 */
export function buildProviderSecrets(creds = {}) {
  const out = {};
  if (creds.nvidiaKey) out.nvidia = creds.nvidiaKey;
  // Extend per-provider as more CLI BYOK keys land.
  return out;
}

/** True when at least one CLI BYOK provider key is configured. */
export function hasProviderSecrets(creds = {}) {
  return Object.keys(buildProviderSecrets(creds)).length > 0;
}