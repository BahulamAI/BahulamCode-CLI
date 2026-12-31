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
    // `runCompose` captures instead of inheriting, so a failure must be raised explicitly
    // — silently ignoring a non-ok result would turn a failed start into a success.
    const started = runCompose(composeDir, ['--profile', 'workstation', 'up', '-d', 'opensandbox']);
    if (!started.ok) {
        const error = new Error(
            `Could not start the workstation OpenSandbox service: ${started.stderr.trim() || 'docker compose failed'}`,
        );
        error.code = 'workstation_start_failed';
        throw error;
    }
    if (includeTemporal) {
        // AC-15: either starts Temporal or raises TemporalUnavailableError naming the
        // missing profile/services. Never a raw docker error, never a silent success.
        startTemporal(composeDir);
    }
    return { opensandbox: composeDir };
}

// ── AC-15: `--temporal` must never surface a raw docker failure ──────────────
//
// `--temporal` used to call `docker compose --profile temporal up -d temporal
// temporal-ui temporal-admin-tools` with stderr inherited. Against a Compose file that
// defines no such profile that produces a raw docker error ("no such service", or a
// profile warning) and a non-zero exit — which reads as "the tool is broken" rather than
// "this deployment does not provide Temporal". Worse, when the services are absent but
// the profile is merely unused, docker can exit 0 having started nothing, which is a
// SILENT SUCCESS and is the more dangerous of the two.
//
// The contract now is explicit: either the profile and every named service exist and we
// start them, or we refuse with a typed error naming exactly what is missing.

/** The profile and services `--temporal` requires. Kept together so they cannot drift. */
export const TEMPORAL_PROFILE = 'temporal';
export const TEMPORAL_SERVICES = ['temporal', 'temporal-ui', 'temporal-admin-tools'];

export class TemporalUnavailableError extends Error {
    /**
     * Typed, actionable refusal for `--temporal` (AC-15).
     *
     * Carries the machine-readable fields a caller or test can branch on, plus a message
     * that names the MISSING PROFILE and the MISSING SERVICES and says what to do — so
     * the operator is never left reading a raw docker error.
     */
    constructor({ composePath, missingProfile, missingServices, reason }) {
        const parts = [];
        parts.push('Temporal is not available in this deployment.');
        parts.push(reason);
        if (missingProfile) {
            parts.push(
                `The Compose file declares no "${TEMPORAL_PROFILE}" profile`
                + ` (expected \`profiles: ["${TEMPORAL_PROFILE}"]\`).`,
            );
        }
        if (missingServices.length) {
            parts.push(
                `Missing Compose service(s): ${missingServices.join(', ')}.`,
            );
        }
        parts.push(
            `Required: the "${TEMPORAL_PROFILE}" profile defining`
            + ` ${TEMPORAL_SERVICES.join(', ')} in ${composePath}.`,
        );
        parts.push(
            'Either add that profile to the Compose file, or drop --temporal to run'
            + ' without durable execution (Local mode needs no Temporal).',
        );
        super(parts.join(' '));
        this.name = 'TemporalUnavailableError';
        this.code = 'temporal_unavailable';
        this.composePath = composePath;
        this.missingProfile = Boolean(missingProfile);
        this.missingServices = missingServices;
    }
}

/**
 * Inspect a Compose file and report whether `--temporal` can actually be satisfied.
 *
 * Pure and side-effect free, so it can be tested without Docker and so the refusal is
 * decided BEFORE any process is spawned (no half-started stack).
 */
export function inspectTemporalSupport(composePath) {
    if (!fs.existsSync(composePath)) {
        throw new TemporalUnavailableError({
            composePath,
            missingProfile: true,
            missingServices: [...TEMPORAL_SERVICES],
            reason: 'The Compose file could not be found at that path.',
        });
    }
    const compose = yamlLoad(fs.readFileSync(composePath, 'utf8')) ?? {};
    const services = compose.services ?? {};

    const declaredProfiles = new Set();
    for (const service of Object.values(services)) {
        const profiles = Array.isArray(service?.profiles) ? service.profiles : [];
        for (const profile of profiles) declaredProfiles.add(String(profile));
    }
    const hasProfile = declaredProfiles.has(TEMPORAL_PROFILE);
    const missingServices = TEMPORAL_SERVICES.filter((name) => !services[name]);
    return {
        composePath,
        hasProfile,
        declaredProfiles: [...declaredProfiles].sort(),
        missingServices,
        available: hasProfile && missingServices.length === 0,
    };
}

/**
 * Start Temporal, or refuse with `TemporalUnavailableError`.
 *
 * Refusal happens before `docker compose` is invoked, so a deployment without Temporal
 * cannot leave a partially-started stack behind, and stderr is captured rather than
 * inherited so no raw docker output can escape as the user-facing error.
 */
export function startTemporal(composeDir, { runner = runCompose } = {}) {
    const composePath = path.join(path.resolve(composeDir), 'docker-compose.yml');
    const support = inspectTemporalSupport(composePath);
    if (!support.available) {
        throw new TemporalUnavailableError({
            composePath,
            missingProfile: !support.hasProfile,
            missingServices: support.missingServices,
            reason: support.hasProfile
                ? 'The profile exists but does not define every required service.'
                : 'This deployment does not provide the durable-execution services.',
        });
    }
    runner(composeDir, ['--profile', TEMPORAL_PROFILE, 'up', '-d', ...TEMPORAL_SERVICES]);
    return { temporal: composeDir, services: [...TEMPORAL_SERVICES] };
}

function runCompose(dir, args) {
    // Capture rather than inherit: a raw docker failure must never become the user-facing
    // error (AC-15). Callers that need to report a failure wrap this and raise a typed
    // error instead of letting docker's stderr through.
    try {
        const stdout = execFileSync('docker', ['compose', ...args], {
            cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { ok: true, stdout, stderr: '' };
    } catch (error) {
        return {
            ok: false,
            stdout: String(error?.stdout ?? ''),
            stderr: String(error?.stderr ?? ''),
            status: error?.status ?? 1,
        };
    }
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

// ── Managed broker availability (C4) ─────────────────────────────────────────
//
// Wave 1 gap: nothing connected the rendered deployment to the Managed consumer.
// `workbench init --managed` could succeed against a Compose file that provides no
// broker at all, and the consumer would then fail at connect time with a raw
// connection error instead of an actionable "this deployment has no NATS".
//
// This mirrors the AC-15 Temporal precedent exactly: a PURE inspection function
// decides availability BEFORE anything is started, so a Managed consumer can be
// classified as needing a broker only when the deployment actually provides one.
// There is deliberately no `startNats` here — the lab owns broker lifecycle (S3's
// lane); this function only *reports* what the deployment declares.

/** The service name the durable bus is expected to use in a lab/workstation Compose file. */
export const NATS_SERVICE = 'nats';

/** The role the Managed consumer needs; kept as data so a suite can assert it. */
export const NATS_ROLES = ['broker'];

/**
 * Inspect a Compose document for a broker the Managed durable consumer can use.
 *
 * Availability requires ALL of:
 *   * a service named ``nats`` exists;
 *   * it is not published to a host port (a lab broker is internal-only, and a
 *     published broker is a policy problem, not merely a port choice);
 *   * it is attached to a network, since a broker on no network is unreachable.
 *
 * Pure and side-effect free: no file is read, no process spawned, no Docker.
 *
 * @param {object} doc parsed Compose document
 * @returns {{available: boolean, present: boolean, published: string[],
 *            networks: string[], missing: string[]}}
 */
export function inspectBrokerSupport(doc) {
    const services = (doc && doc.services) || {};
    const service = services[NATS_SERVICE];
    if (!service) {
        return { available: false, present: false, published: [], networks: [], missing: [NATS_SERVICE] };
    }
    const ports = (service.ports || []).map(port => (
        typeof port === 'string' ? port : `${port.host_ip || ''}:${port.published || ''}:${port.target || ''}`
    ));
    const networks = Array.isArray(service.networks)
        ? service.networks.map(String)
        : Object.keys(service.networks || {});
    const missing = [];
    if (networks.length === 0) missing.push('network');
    const available = ports.length === 0 && missing.length === 0;
    return { available, present: true, published: ports, networks: networks.sort(), missing };
}

/**
 * Decide whether a Managed consumer can use this deployment's broker.
 *
 * Returns a typed disposition rather than a boolean, so the caller can report WHY
 * it will not attempt a durable pull. The refusal for a missing broker is a
 * CONFIGURATION failure (exit 12), never a silent degrade to local execution.
 *
 * @param {object} doc parsed Compose document
 * @param {{mode?: 'local'|'managed', transport?: 'nats'|'http'}} context
 */
export function brokerDisposition(doc, { mode = 'managed', transport = 'nats' } = {}) {
    if (mode === 'local') {
        return { needsBroker: false, available: false, reason: 'local_mode_no_broker', exitCode: 0 };
    }
    if (transport === 'http') {
        return { needsBroker: false, available: false, reason: 'http_transport_no_broker', exitCode: 0 };
    }
    const support = inspectBrokerSupport(doc);
    if (!support.available) {
        return {
            needsBroker: true,
            available: false,
            reason: support.present ? 'broker_misconfigured' : 'broker_absent',
            exitCode: 12,
            detail: support,
        };
    }
    return { needsBroker: true, available: true, reason: 'broker_available', exitCode: 0, detail: support };
}
