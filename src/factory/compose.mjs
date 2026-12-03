import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { load as yamlLoad, dump as yamlDump } from 'js-yaml';

export const WORKSTATION_SERVICES = ['opensandbox'];

/**
 * Text block inserted into the authoritative compose file.
 * Intentionally plain YAML (no anchors) so the round-trip never rewrites
 * or inlines the file's existing `&platform` anchors: the merge is
 * surgical — the rest of the file stays byte-identical.
 */
const OPEN_SANDBOX_SERVICE_TEXT = `  # WORKSTATION PROFILE (PRD-122 rev 4) — added by \`factory init\` (Bahulam Code CLI).
  # OpenSandbox sandbox runtime. Never part of the hosted platform services.
  opensandbox:
    build:
      context: ../POC/opensandbox-wrapper
      dockerfile: docker/Dockerfile.server
    profiles: [workstation]
    ports: ["127.0.0.1:8090:8080"]   # workstation-only loopback binding
    environment:
      SANDBOX_CONFIG_PATH: /etc/opensandbox/server.toml
      OPENSANDBOX_INSECURE_SERVER: "YES"   # Local workstation only; host port is loopback-bound.
    volumes:
      - ./config/opensandbox/server.toml:/etc/opensandbox/server.toml:ro
      - /var/run/docker.sock:/var/run/docker.sock
      - /tmp/opensandbox-workspace:/tmp/opensandbox-workspace
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8080/health',timeout=3)"]
      interval: 5s
      timeout: 5s
      retries: 10
      start_period: 10s

`;

export function loadCompose(composePath) {
    if (!fs.existsSync(composePath)) throw new Error(`compose file not found: ${composePath}`);
    return yamlLoad(fs.readFileSync(composePath, 'utf-8'));
}

/** Assert no platform service is inside the workstation profile. */
export function assertNoPlatformInWorkstation(doc) {
    const offenders = [];
    for (const [name, svc] of Object.entries(doc.services || {})) {
        const profiles = svc.profiles || [];
        if (profiles.includes('workstation') && !WORKSTATION_SERVICES.includes(name)) offenders.push(name);
    }
    if (offenders.length) {
        throw new Error(`Platform services must not run in the workstation profile: ${offenders.join(', ')}`);
    }
}

/** Semantic-only merge view (used for verification/reporting; never written). */
export function mergeWorkstationServices(doc) {
    const services = { ...(doc.services || {}) };
    // Represent the opensandbox insertion as YAML text parse so `names` stays truthful.
    const injected = yamlLoad(OPEN_SANDBOX_SERVICE_TEXT);
    services.opensandbox = { ...(services.opensandbox || {}), ...(injected.opensandbox || {}) };
    return { ...doc, services };
}

export function composeDump(doc) {
    return yamlDump(doc, { indent: 2, noRefs: true, sortKeys: false, lineWidth: -1 });
}

/**
 * Step 2: verify + merge (idempotent, surgical) into the authoritative compose.
 *
 * The file is modified ONLY by inserting the opensandbox service block before
 * the `volumes:` section when it is missing. Anchors, comments, and every other
 * byte are preserved. `dryRun` validates and reports without writing.
 */
export function verifyAndMergeCompose({ composeDir, dryRun }) {
    const composePath = path.join(composeDir, 'docker-compose.yml');
    const raw = fs.readFileSync(composePath, 'utf-8');

    // Read-only semantic checks — never rewrites the file.
    const doc = yamlLoad(raw);
    assertNoPlatformInWorkstation(doc);

    const hasService = Boolean(doc.services?.opensandbox);
    const changed = !hasService;
    let effective = doc;
    if (changed) {
        const anchor = /^volumes:\s*$/m;
        const m = raw.match(anchor);
        if (!m || m.index === undefined) {
            throw new Error('Cannot merge workstation services: no top-level `volumes:` section found in compose.');
        }
        const out = raw.slice(0, m.index) + OPEN_SANDBOX_SERVICE_TEXT + raw.slice(m.index);
        effective = yamlLoad(out);
        if (!dryRun) fs.writeFileSync(composePath, out);
    }

    validateOpenSandboxService(effective.services?.opensandbox);

    const names = Object.keys(effective.services || {}).filter(name => {
        const profiles = effective.services[name]?.profiles || [];
        return profiles.includes('workstation');
    });
    return { composePath, workstationServices: names, changed };
}

/** Step 3: start only the workstation stack (explicit service names, never bare `up`). */
export function startWorkstation({ composeDir, includeTemporal = false }) {
    runCompose(composeDir, ['--profile', 'workstation', 'up', '-d', 'opensandbox']);
    if (includeTemporal) {
        runCompose(composeDir, ['--profile', 'temporal', 'up', '-d', 'temporal', 'temporal-ui', 'temporal-admin-tools']);
    }
    return { opensandbox: composeDir };
}

function validateOpenSandboxService(service) {
    if (!service) throw new Error('The workstation Compose profile must define opensandbox.');
    const profiles = Array.isArray(service.profiles) ? service.profiles : [];
    if (!profiles.includes('workstation')) throw new Error('Compose service opensandbox must use the workstation profile.');
    const ports = (service.ports || []).map(port => typeof port === 'string' ? port : `${port.host_ip || ''}:${port.published || ''}:${port.target || ''}`);
    if (!ports.some(port => port.includes('127.0.0.1:8090:8080'))) {
        throw new Error('Compose service opensandbox must bind 127.0.0.1:8090 to container port 8080. Update the authoritative bahulam-deploy-dashboard/docker-compose.yml and retry.');
    }
    const configMount = (service.volumes || []).some(volume => {
        if (typeof volume === 'string') return volume.includes('server.toml:/etc/opensandbox/server.toml:ro');
        return volume.target === '/etc/opensandbox/server.toml' && volume.read_only === true;
    });
    if (!configMount) throw new Error('Compose service opensandbox must mount server.toml read-only.');
}

function runCompose(dir, args) {
    execFileSync('docker', ['compose', ...args], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'], env: process.env });
}
