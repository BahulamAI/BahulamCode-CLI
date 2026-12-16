/**
 * Backend URL resolver — auto-detects the correct backend based on environment.
 *
 * Priority:
 *   1. BAHULAM_BACKEND_URL env var (explicit override, for dev/admin testing)
 *   2. BAHULAM_ENV or NODE_ENV → mapped to known URLs
 *   3. Default: production
 */

const BACKEND_URLS = {
    // Supported environments:
    //   local      — Docker Compose backend on the developer's own machine.
    //   production — Bahulam Cloud live (api.bahulam.ai).
    //   bundled    — CLI-local Python runtime spawned as a subprocess. URL is
    //                overridden by bundled-runtime.mjs at spawn time; sentinel
    //                value below is only used if the runtime isn't up yet.
    //
    // For custom dev/staging URLs, set BAHULAM_BACKEND_URL directly.
    local:       'http://127.0.0.1:8150',
    production:  'https://api.bahulam.ai',
    bundled:     'http://127.0.0.1:0',   // sentinel — real URL comes from bundled-runtime.mjs
};

// Aliases (backwards compat + convenience)
BACKEND_URLS.prod    = BACKEND_URLS.production;
BACKEND_URLS.docker  = BACKEND_URLS.local;

const WEB_URLS = {
    local:       'http://localhost:3100',
    production:  'https://bahulam.ai',
    bundled:     'http://localhost:3100',   // bundled mode reuses local web if user runs it
};
WEB_URLS.prod    = WEB_URLS.production;
WEB_URLS.docker  = WEB_URLS.local;

/**
 * Resolve the web dashboard URL from environment.
 * @returns {string}
 */
export function resolveWebUrl() {
    if (process.env.BAHULAM_WEB_URL) {
        return process.env.BAHULAM_WEB_URL.replace(/\/$/, '');
    }
    const env = (process.env.BAHULAM_ENV || process.env.NODE_ENV || 'production').toLowerCase();
    return WEB_URLS[env] || WEB_URLS.production;
}

/**
 * Resolve the backend URL from environment.
 *
 * For dev/staging, set BAHULAM_BACKEND_URL=<your-url> explicitly.
 * @returns {string}
 */
export function resolveBackendUrl() {
    // 1. Explicit env var override (for dev/admin testing)
    if (process.env.BAHULAM_BACKEND_URL) {
        return process.env.BAHULAM_BACKEND_URL.replace(/\/$/, '');
    }

    // 2. Environment-based detection
    const env = (process.env.BAHULAM_ENV || process.env.NODE_ENV || 'production').toLowerCase();
    const url = BACKEND_URLS[env];
    if (url) return url;

    // 3. Fallback to production
    return BACKEND_URLS.production;
}

/**
 * Resolve the Gateway URL used by npm-owned orchestration.
 *
 * A local backend token must be validated by a Gateway configured against
 * that same local backend; sending it to the production Gateway produces a
 * misleading 401. Keep the explicit override for custom deployments.
 */
export function resolveGatewayUrl() {
    if (process.env.BAHULAM_GATEWAY_URL) {
        return process.env.BAHULAM_GATEWAY_URL.replace(/\/+$/, '');
    }
    const env = (process.env.BAHULAM_ENV || process.env.NODE_ENV || 'production').toLowerCase();
    if (env === 'local' || env === 'docker') return 'http://127.0.0.1:8180/v1';
    return 'https://gateway.bahulam.ai/v1';
}
