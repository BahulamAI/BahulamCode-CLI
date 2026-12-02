import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { load as yamlLoad, dump as yamlDump } from 'js-yaml';

export const WORKSTATION_SERVICES = ['opensandbox'];

/** Services that are hosted-only and must never appear in the workstation profile. */
export const PLATFORM_SERVICES = new Set([
    'backend-api', 'backend', 'bahulam-gateway', 'gateway', 'web', 'studio-backend',
    'kg-service', 'microvm-orchestrator', 'plugin-nodejs-shard', 'plugin-python-shard',
    'postgres', 'redis-api', 'redis-mcp', 'azurite', 'neo4j', 'control-plane',
]);

const OPEN_SANDBOX_SERVICE = {
    build: {
        context: '../POC/opensandbox-wrapper',
        dockerfile: 'docker/Dockerfile.server',
    },
    profiles: ['workstation'],
    ports: ['8090:8080'],
    environment: {
        SANDBOX_CONFIG_PATH: '/etc/opensandbox/server.toml',
        OPENSANDBOX_INSECURE_SERVER: 'YES',
    },
    volumes: [
        './config/opensandbox/server.toml:/etc/opensandbox/server.toml:ro',
        '/var/run/docker.sock:/var/run/docker.sock',
        '/tmp/opensandbox-workspace:/tmp/opensandbox-workspace',
    ],
    healthcheck: {
        test: ['CMD', 'python', '-c', "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8080/healthz',timeout=3)"],
        interval: '5s',
        timeout: '5s',
        retries: 10,
        start_period: '10s',
    },
};

export function loadCompose(composePath) {
    if (!fs.existsSync(composePath)) throw new Error(`compose file not found: ${composePath}`);
    return yamlLoad(fs.readFileSync(composePath, 'utf-8'));
}

/** Assert no platform service is inside the workstation profile. */
export function assertNoPlatformInWorkstation(doc) {
    const offenders = [];
    for (const [name, svc] of Object.entries(doc.services || {})) {
        const profiles = svc.profiles || [];
        if (profiles.includes('workstation') && !WORKSTATION_SERVICES.includes(name)) {
            if (PLATFORM_SERVICES.has(name)) offenders.push(name);
        }
    }
    if (offenders.length) {
        throw new Error(`Platform services must not run in the workstation profile: ${offenders.join(', ')}`);
    }
}

/** Idempotent merge: only owns the opensandbox service; never touches other services/volumes/secrets. */
export function mergeWorkstationServices(doc, { includeTemporal = false } = {}) {
    const services = { ...(doc.services || {}) };
    const existing = services.opensandbox || {};
    services.opensandbox = mergeOwned(existing, OPEN_SANDBOX_SERVICE);
    return { ...doc, services };
}

function mergeOwned(existing, owned) {
    const out = { ...existing };
    for (const key of ['build', 'profiles', 'ports', 'environment', 'volumes', 'healthcheck', 'image', 'command']) {
        if (owned[key] !== undefined) out[key] = owned[key];
    }
    return out;
}

export function composeDump(doc) {
    return yamlDump(doc, { indent: 2, noRefs: true, sortKeys: false, lineWidth: -1 });
}

/** Step 2: verify + merge (idempotent) into the authoritative compose. */
export function verifyAndMergeCompose({ composeDir, dryRun }) {
    const composePath = path.join(composeDir, 'docker-compose.yml');
    const doc = loadCompose(composePath);
    assertNoPlatformInWorkstation(doc);
    const merged = mergeWorkstationServices(doc);
    const before = composeDump(doc);
    const after = composeDump(merged);
    if (!dryRun && before !== after) {
        fs.writeFileSync(composePath, after);
    }
    const names = Object.keys(merged.services).filter(name => {
        const profiles = merged.services[name].profiles || [];
        return profiles.includes('workstation');
    });
    return { composePath, workstationServices: names, changed: before !== after };
}

/** Step 3: start only the workstation stack (explicit service names, never bare `up`). */
export function startWorkstation({ composeDir, a2aDir, includeTemporal = false }) {
    runCompose(composeDir, ['--profile', 'workstation', 'up', '-d', 'opensandbox']);
    if (includeTemporal) {
        runCompose(composeDir, ['--profile', 'temporal', 'up', '-d', 'temporal', 'temporal-ui', 'temporal-admin-tools']);
    }
    if (a2aDir && fs.existsSync(path.join(a2aDir, 'docker-compose.yml'))) {
        runCompose(a2aDir, ['up', '-d', 'setup-agent', 'builder-agent']);
    }
    return { opensandbox: composeDir, a2a: a2aDir };
}

function runCompose(dir, args) {
    execFileSync('docker', ['compose', ...args], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
}