import fs from 'node:fs';
import path from 'node:path';

/** Parse a dotenv-style file into an object. Returns {} when missing. */
export function parseEnvFile(filePath) {
    if (!fs.existsSync(filePath)) return {};
    const out = {};
    for (const rawLine of fs.readFileSync(filePath, 'utf-8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || !line.includes('=')) continue;
        const eq = line.indexOf('=');
        const key = line.slice(0, eq).trim();
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        if (key) out[key] = value;
    }
    return out;
}

/** Merge overrides into an env file, preserving existing keys, writing atomically. */
export function mergeEnvFile(filePath, overrides, { mode = 0o600 } = {}) {
    const existing = parseEnvFile(filePath);
    const merged = { ...existing, ...overrides };
    const lines = Object.entries(merged)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n') + (Object.keys(merged).length ? '\n' : '');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, lines, { mode });
    fs.renameSync(tmp, filePath);
    return Object.keys(overrides);
}

/** Key names only — never values — for log output. */
export function redactValues(env) {
    return Object.fromEntries(Object.entries(env).map(([k]) => [k, '***']));
}

/** Platform/hosted-only variable patterns that must never appear in workstation config. */
export const PLATFORM_PREFIXES = [
    'NEO4J_', 'REDIS_', 'POSTGRES_', 'SUPABASE_', 'ADO_PAT',
    'RAZORPAY_', 'STRIPE_', 'BAHULAM_PLATFORM_URL', 'AZURE_', 'TEMPORAL_CLOUD_',
    'BAHULAM_GATEWAY_', 'MICROVM_ORCHESTRATOR_', 'KG_SERVICE_', 'CONTROL_PLANE_',
];
export const PLATFORM_EXACT = [
    'CONTROL_PLANE_URL', 'CONTROL_PLANE_API_URL', 'CONTROL_PLANE_API',
    'BAHULAM_PLATFORM_API_URL', 'BAHULAM_BACKEND_URL', 'BAHULAM_GATEWAY_URL',
    'GATEWAY_URL', 'KG_SERVICE_URL', 'MICROVM_ORCHESTRATOR_URL',
];

/** Returns the list of platform vars present in an env file (names only). */
export function findPlatformVars(env) {
    const found = [];
    for (const key of Object.keys(env)) {
        const isPlatform = PLATFORM_PREFIXES.some(p => key.startsWith(p)) || PLATFORM_EXACT.includes(key);
        if (!isPlatform) continue;
        // A loopback URL for a platform URL var is a LOCAL dev target, not a
        // hosted platform endpoint. Tolerate it (so bahulamCli-dev's loopback
        // BAHULAM_GATEWAY_URL=127.0.0.1:8180 doesn't block `workbench init`) while
        // still refusing real production URLs.
        if (PLATFORM_URL_KEYS.has(key) && isLoopbackUrlValue(env[key])) continue;
        found.push(key);
    }
    return found;
}

/** URL-typed platform vars whose value may legitimately point at loopback in dev. */
const PLATFORM_URL_KEYS = new Set([...PLATFORM_EXACT, 'BAHULAM_PLATFORM_URL']);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackUrlValue(value) {
    const v = String(value ?? '').trim();
    if (!v) return false;
    try {
        return LOOPBACK_HOSTS.has(new URL(v).hostname);
    } catch {
        return false;
    }
}
