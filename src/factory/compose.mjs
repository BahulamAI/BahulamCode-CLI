import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { load as yamlLoad, dump as yamlDump } from 'js-yaml';

export const WORKSTATION_SERVICES = ['opensandbox'];
export const OPENSANDBOX_BUILD_CONTEXT_ENV = 'BAHULAM_OPENSANDBOX_BUILD_CONTEXT';
export const OPENSANDBOX_HOST_PORT_ENV = 'BAHULAM_OPENSANDBOX_PORT';
export const DEFAULT_OPENSANDBOX_HOST_PORT = 8090;

/** Resolve the loopback host port the workstation OpenSandbox binds to. */
export function opensandboxHostPort({ env = process.env } = {}) {
    const raw = env[OPENSANDBOX_HOST_PORT_ENV];
    const parsed = raw ? Number.parseInt(String(raw), 10) : NaN;
    return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : DEFAULT_OPENSANDBOX_HOST_PORT;
}

/**
 * AC-2 (S-2): the workstation Compose build context for opensandbox is
 * resolved to a PINNED-REF checkout — a git worktree whose HEAD ref is
 * measured and recorded — never the unpinned relative sibling path that
 * existed at the base (compose.mjs:17-19, C6). Resolution is fail-closed:
 * an unpinned, missing, or non-git context is a hard error.
 */
export function resolveOpensandboxBuildContext({ env = process.env, git = runGit, composeDir = null, configuredPath = null } = {}) {
    const override = env[OPENSANDBOX_BUILD_CONTEXT_ENV];
    let contextPath;
    let source;
    if (override && String(override).trim()) {
        contextPath = path.resolve(String(override).trim());
        source = OPENSANDBOX_BUILD_CONTEXT_ENV;
    } else if (configuredPath && String(configuredPath).trim()) {
        contextPath = path.resolve(String(configuredPath).trim());
        source = 'workstation-config';
    } else if (composeDir) {
        const composePath = path.join(path.resolve(composeDir), 'docker-compose.yml');
        if (!fs.existsSync(composePath)) throw new Error(`Could not locate the authoritative docker-compose.yml: ${composePath}`);
        const compose = yamlLoad(fs.readFileSync(composePath, 'utf8'));
        const raw = compose.services?.opensandbox?.build?.context;
        if (raw && typeof raw === 'string') {
            contextPath = path.resolve(composeDir, raw);
            source = 'compose-file';
        } else {
            contextPath = path.resolve(composeDir, '..', 'Bahulam-OpenSandbox');
            source = 'conventional-sibling';
        }
    } else {
        throw new Error(`No OpenSandbox server is running and no deployment Compose file was found. Run init from the deployment workspace or pass --compose-dir; ${OPENSANDBOX_BUILD_CONTEXT_ENV} is only needed when Compose does not declare services.opensandbox.build.context.`);
    }
    if (!fs.existsSync(contextPath)) {
        throw new Error(`OpenSandbox build context does not exist: ${contextPath} (AC-2).`);
    }
    if (!fs.existsSync(path.join(contextPath, 'docker', 'Dockerfile.server'))) {
        throw new Error(`OpenSandbox build context is not a valid checkout (missing docker/Dockerfile.server): ${contextPath} (AC-2).`);
    }
    let ref;
    try {
        ref = String(git(['-C', contextPath, 'rev-parse', '--verify', 'HEAD'])).trim();
    } catch (error) {
        throw new Error(`OpenSandbox build context is not a git checkout (${contextPath}): ${error?.message || error} (AC-2).`);
    }
    if (!/^[0-9a-f]{40}$/i.test(ref)) {
        throw new Error(`OpenSandbox build context has no pinned commit ref: ${contextPath} (AC-2).`);
    }
    let branch = '';
    try { branch = String(git(['-C', contextPath, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim(); } catch { branch = ''; }
    return { contextPath, ref, branch, source, recordedAt: new Date().toISOString() };
}

function runGit(args) {
    return execFileSync('git', args, { encoding: 'utf8' });
}

/**
 * Text block inserted into the authoritative compose file.
 * Intentionally plain YAML (no anchors) so the round-trip never rewrites
 * or inlines the file's existing `&platform` anchors: the merge is
 * surgical — the rest of the file stays byte-identical.
 *
 * `build.context` is the resolved PINNED-REF checkout path (AC-2/S-2);
 * the template below is rendered per-merge with the pinned path inline.
 */
function openSandboxServiceText(buildContextPath, hostPort = DEFAULT_OPENSANDBOX_HOST_PORT) {
    const context = JSON.stringify(buildContextPath);
    return `  # WORKSTATION PROFILE (PRD-122 rev 4) — added by \`workbench init\` (Bahulam Code CLI).
  # OpenSandbox sandbox runtime. Never part of the hosted platform services.
  # AC-2/S-2: build context is a pinned-ref checkout (ref recorded from
  # provisioning evidence) — never the unpinned relative sibling path.
  opensandbox:
    build:
      context: ${context}
      dockerfile: docker/Dockerfile.server
    profiles: [workstation]
    ports: ["127.0.0.1:${hostPort}:8080"]   # workstation-only loopback binding (host port configurable)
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

  # Wrapper — the CLI-side sandbox execution entrypoint (run via: docker compose run wrapper).
  # Reaches opensandbox over the compose network (opensandbox:8080); publishes no host port.
  wrapper:
    build:
      context: ${context}
    environment:
      OPENSANDBOX_LOCAL_DOMAIN: "opensandbox:8080"
      OPENSANDBOX_LOCAL_USE_SERVER_PROXY: "true"
      WORKSPACE_PATH: "/tmp/opensandbox-workspace"
    volumes:
      - "/tmp/opensandbox-workspace:/tmp/opensandbox-workspace"

`;
}

export function loadCompose(composePath) {
    if (!fs.existsSync(composePath)) throw new Error(`compose file not found: ${composePath}`);
    return yamlLoad(fs.readFileSync(composePath, 'utf-8'));
}

/** Validate the services init actually starts; unrelated profiled services are not started. */
export function assertNoPlatformInWorkstation(doc) {
    for (const name of WORKSTATION_SERVICES) {
        const service = doc.services?.[name];
        if (!service) continue; // verifyAndMergeCompose may inject opensandbox below.
        const profiles = service.profiles || [];
        if (!profiles.includes('workstation')) {
            throw new Error(`Compose service ${name} must use the workstation profile.`);
        }
    }
}

/** Semantic-only merge view (used for verification/reporting; never written). */
export function mergeWorkstationServices(doc, { buildContextPath = null, hostPort = DEFAULT_OPENSANDBOX_HOST_PORT } = {}) {
    const context = buildContextPath ?? resolveOpensandboxBuildContext().contextPath;
    const services = { ...(doc.services || {}) };
    // Represent the opensandbox insertion as YAML text parse so `names` stays truthful.
    const injected = yamlLoad(openSandboxServiceText(context, hostPort));
    services.opensandbox = { ...(services.opensandbox || {}), ...(injected.opensandbox || {}) };
    return { ...doc, services };
}

export function composeDump(doc) {
    return yamlDump(doc, { indent: 2, noRefs: true, sortKeys: false, lineWidth: -1 });
}

/** Validate the existing opensandbox build context is a pinned checkout (AC-2). */
function assertPinnedBuildContext(service, { git = runGit, baseDir = process.cwd() } = {}) {
    const build = service?.build;
    const raw = typeof build === 'string' ? build : build?.context;
    if (!raw || typeof raw !== 'string') {
        throw new Error('Compose service opensandbox must pin its build context (AC-2).');
    }
    const contextPath = path.resolve(baseDir, raw);
    if (!fs.existsSync(contextPath) || !fs.existsSync(path.join(contextPath, 'docker', 'Dockerfile.server'))) {
        throw new Error(`Compose service opensandbox build context is not a valid checkout: ${raw} (AC-2).`);
    }
    let ref;
    try {
        ref = String(git(['-C', contextPath, 'rev-parse', '--verify', 'HEAD'])).trim();
    } catch {
        throw new Error(`Compose service opensandbox build context is not a git checkout: ${raw} (AC-2).`);
    }
    if (!/^[0-9a-f]{40}$/i.test(ref)) {
        throw new Error(`Compose service opensandbox build context has no pinned commit ref: ${raw} (AC-2).`);
    }
    return { contextPath, ref, source: 'compose-file' };
}

/**
 * Step 2: verify + merge (idempotent, surgical) into the authoritative compose.
 *
 * The file is modified ONLY by inserting the opensandbox service block before
 * the `volumes:` section when it is missing. Anchors, comments, and every other
 * byte are preserved. `dryRun` validates and reports without writing.
 *
 * AC-2/S-2: a newly inserted service uses `opts.buildContext` (resolved via
 * resolveOpensandboxBuildContext); a pre-existing service must itself pin a
 * checkout. The used ref is returned (recorded in provisioning evidence).
 */
export function verifyAndMergeCompose({ composeDir, dryRun, buildContext = null, opensandboxHostPort = DEFAULT_OPENSANDBOX_HOST_PORT }) {
    const composePath = path.join(composeDir, 'docker-compose.yml');
    const raw = fs.readFileSync(composePath, 'utf-8');

    // Read-only semantic checks — never rewrites the file.
    const doc = yamlLoad(raw);
    assertNoPlatformInWorkstation(doc);

    const hasService = Boolean(doc.services?.opensandbox);
    const pinned = buildContext
        ? normalizeResolvedPin(buildContext)
        : (hasService ? assertPinnedBuildContext(doc.services.opensandbox, { baseDir: composeDir }) : resolveOpensandboxBuildContext());
    const changed = !hasService;
    let effective = doc;
    if (changed) {
        // Splice before a top-level `volumes:` section when one exists (base
        // dashboard compose layout). A compose with NO top-level `volumes:`
        // (the OpenSandbox POC) is tolerated: the workstation service is
        // appended at end-of-file as a `services:` child instead of failing
        // (AC-2 / CODE-init-compose). Volumes are validated only when present.
        const anchor = /^volumes:\s*$/m;
        const m = raw.match(anchor);
        let out;
        if (m && m.index !== undefined) {
            out = raw.slice(0, m.index) + openSandboxServiceText(pinned.contextPath, opensandboxHostPort) + raw.slice(m.index);
        } else {
            const separator = raw.endsWith('\n') ? '' : '\n';
            out = raw + separator + openSandboxServiceText(pinned.contextPath, opensandboxHostPort);
        }
        effective = yamlLoad(out);
        if (!dryRun) fs.writeFileSync(composePath, out);
    }

    validateOpenSandboxService(effective.services?.opensandbox, opensandboxHostPort);
    assertPinnedBuildContext(effective.services?.opensandbox, { baseDir: composeDir });

    const names = WORKSTATION_SERVICES.filter(name => Boolean(effective.services?.[name]));
    return { composePath, workstationServices: names, changed, buildContext: pinned };
}

function normalizeResolvedPin(pin) {
    if (!pin?.contextPath || !pin?.ref) throw new Error('Invalid resolved build context pin (AC-2).');
    return { ...pin };
}

/** Step 3: start only the workstation stack (explicit service names, never bare `up`). */
export function startWorkstation({ composeDir, includeTemporal = false }) {
    runCompose(composeDir, ['--profile', 'workstation', 'up', '-d', 'opensandbox']);
    if (includeTemporal) {
        runCompose(composeDir, ['--profile', 'temporal', 'up', '-d', 'temporal', 'temporal-ui', 'temporal-admin-tools']);
    }
    return { opensandbox: composeDir };
}

function validateOpenSandboxService(service, hostPort = DEFAULT_OPENSANDBOX_HOST_PORT) {
    if (!service) throw new Error('The workstation Compose profile must define opensandbox.');
    const profiles = Array.isArray(service.profiles) ? service.profiles : [];
    if (!profiles.includes('workstation')) throw new Error('Compose service opensandbox must use the workstation profile.');
    const ports = (service.ports || []).map(port => typeof port === 'string' ? port : `${port.host_ip || ''}:${port.published || ''}:${port.target || ''}`);
    if (!ports.some(port => port.includes(`127.0.0.1:${hostPort}:8080`))) {
        throw new Error(`Compose service opensandbox must bind 127.0.0.1:${hostPort} to container port 8080. Update the authoritative bahulam-deploy-dashboard/docker-compose.yml and retry.`);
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
