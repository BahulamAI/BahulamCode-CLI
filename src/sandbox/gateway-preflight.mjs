import { resolveGatewayUrl } from '../core/backend-url.mjs';

/**
 * AC-B1 gateway/token pre-flight. Runs BEFORE any boot/exec step: probes the
 * live gateway reachability and the local token validity and records ONLY
 * RESULTS — booleans, HTTP status codes, and timestamps. Token VALUES are
 * never logged, printed, or returned by any code path here (validation mode:
 * presence + HTTP verdict only).
 */

export const GATEWAY_MODELS_ENDPOINT = '/models';

/**
 * @param {object} [opts]
 * @param {string} [opts.gatewayUrl]   resolved gateway base URL
 * @param {string|null} [opts.token]   bearer token for the validity probe (value never echoed)
 * @param {number} [opts.timeoutMs]
 * @param {function} [opts.fetchImpl]
 * @returns {Promise<object>} probe RESULTS only
 */
export async function preflightGatewayAndToken({
    gatewayUrl = resolveGatewayUrl(), token = null, timeoutMs = 5_000, fetchImpl = fetch,
} = {}) {
    const result = {
        probeUrl: stripAuth(gatewayUrl),
        gatewayReachable: false,
        gatewayHttpStatus: null,
        tokenPresent: Boolean(token && typeof token === 'string' && token.length > 0),
        tokenValid: null,
        tokenProbeHttpStatus: null,
        probeError: null,
        recordedAt: new Date().toISOString(),
    };
    const base = String(gatewayUrl).replace(/\/+$/, '');
    const modelsUrl = base.endsWith('/v1') ? `${base}${GATEWAY_MODELS_ENDPOINT}` : `${base}/v1${GATEWAY_MODELS_ENDPOINT}`;
    const attempt = (url, headers) => runProbe(url, { timeoutMs, fetchImpl, headers });
    try {
        const reachability = await attempt(modelsUrl, null);
        if (reachability.aborted) {
            result.probeError = `gateway not reachable (timeout ${timeoutMs}ms)`;
            return result;
        }
        if (reachability.error) {
            result.gatewayReachable = false;
            result.probeError = reachability.error;
            return result;
        }
        result.gatewayReachable = true;
        result.gatewayHttpStatus = reachability.status;
        if (!result.tokenPresent) {
            result.tokenValid = false;
            result.tokenProbeHttpStatus = null;
            return result;
        }
        const validity = await attempt(modelsUrl, { Authorization: `Bearer ${token}` });
        result.tokenProbeHttpStatus = validity.aborted || validity.error ? null : validity.status;
        result.tokenValid = validity.aborted ? null : isAuthorized(validity.status);
        if (validity.aborted) result.probeError = `token validity probe timed out (${timeoutMs}ms) — value never transmitted, results only`;
        if (validity.error) result.probeError = validity.error;
        return result;
    } catch (error) {
        result.gatewayReachable = false;
        result.probeError = error?.message || String(error);
        return result;
    }
}

function isAuthorized(status) {
    if (status === null || status === undefined) return null;
    if (status >= 200 && status < 300) return true;
    if (status === 401 || status === 403) return false;
    return null;
}

async function runProbe(url, { timeoutMs, fetchImpl, headers }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchImpl(url, {
            method: 'GET',
            signal: controller.signal,
            headers: headers ?? undefined,
        });
        try { await res.arrayBuffer(); } catch { /* drain for keep-alive */ }
        return { status: res.status, aborted: false, error: null };
    } catch (error) {
        return { status: null, aborted: error?.name === 'AbortError', error: error?.name === 'AbortError' ? null : (error?.message || String(error)) };
    } finally {
        clearTimeout(timer);
    }
}

function stripAuth(url) {
    try {
        const parsed = new URL(String(url));
        parsed.username = '';
        parsed.password = '';
        return parsed.href.replace(/\/+$/, '');
    } catch { return String(url); }
}

/**
 * Fail-closed local pre-flight used by `serve --local --preflight-gateway`:
 * loads credentials, probes, and throws on unreachable gateway or invalid
 * token. The thrown error carries RESULTS only (AC-B1: value never logged).
 */
export async function runGatewayTokenPreflight({ gatewayUrl = resolveGatewayUrl(), timeoutMs = 5_000 } = {}) {
    const { BahulamAuth } = await import('../auth/bahulam-auth.mjs');
    const { token } = new BahulamAuth().loadCredentials();
    const result = await preflightGatewayAndToken({ gatewayUrl, token, timeoutMs });
    const { gatewayReachable, tokenValid } = result;
    if (!gatewayReachable) {
        const detail = result.probeError ? ` (${result.probeError})` : '';
        throw new Error(`Gateway pre-flight FAILED: ${result.probeUrl} is unreachable${detail}. Results recorded; no token values logged (AC-B1).`);
    }
    if (!result.tokenPresent) throw new Error('Gateway pre-flight FAILED: no local gateway token present. Sign in with the local Bahulam CLI (AC-B1).');
    if (tokenValid !== true) {
        throw new Error(`Gateway pre-flight FAILED: local gateway token is not valid (probe HTTP ${result.tokenProbeHttpStatus}). Sign in again (AC-B1).`);
    }
    return { ...result, gatewayReachable, tokenValid: true };
}