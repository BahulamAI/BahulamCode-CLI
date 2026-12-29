import fs from 'node:fs';
import path from 'node:path';
import { findPlatformVars, parseEnvFile } from './env.mjs';
import { bahulamHome, projectHash } from '../core/paths.mjs';
import { createRunJournal } from './run-journal.mjs';
import {
    loadAgentRegistry, writeAgentRegistry, upsertRegistryRow, emitRegistryRows,
    buildOrchestratorRow, buildRepositoryRow, REGISTRY_SCHEMA,
} from '../sandbox/registry.mjs';
import { repoAgentPort, orchestratorAgentPort, workbenchCardUrl, withWorkbenchRoutes } from './workbench-routes.mjs';

export { repoAgentPort, orchestratorAgentPort } from './workbench-routes.mjs';

const GENERATED_AGENT_FILES = {
    'worker.json': {
        name: 'worker',
        description: 'Handles bounded tasks in this repository and returns evidence.',
        role: 'coding',
        capabilities: ['repository.inspect', 'repository.change'],
        tools: ['read_file', 'search_code', 'list_files', 'write_file', 'run_command', 'RemoteTrigger'],
        can_delegate: true,
        prompt: [
            'You are the Bahulam agent for this repository.',
            'Follow the repository AGENTS.md and task scope. Use your configured project subagents for bounded investigations when useful.',
            'For tasks owned by another repository, use RemoteTrigger with protocol="a2a" and only that repository agent’s registered agent_card_url.',
            'Return a concise result with file references, evidence, and any checks performed. State clearly when no changes were made.',
        ].join('\n'),
    },
    'repo-explorer.json': {
        name: 'repo-explorer',
        description: 'Read-only repository investigator used by the repository agent.',
        role: 'researcher',
        capabilities: ['repository.inspect'],
        tools: ['read_file', 'search_code', 'list_files'],
        can_delegate: false,
        prompt: [
            'Investigate the assigned question using read-only repository tools.',
            'Return relevant paths, concise findings, and evidence. Do not modify files or infer facts without support.',
        ].join('\n'),
    },
};

const ORCHESTRATOR_AGENT = {
    name: 'orchestrator',
    description: 'Coordinates scoped work across registered repository agents.',
    role: 'coordinator',
    capabilities: ['workbench.coordinate', 'a2a.route'],
    tools: ['read_file', 'search_code', 'list_files', 'RemoteTrigger'],
    can_delegate: true,
    prompt: [
        'You are the single Bahulam Workbench orchestrator for this workstation.',
        `Read the repository registry at ${path.join(bahulamHome(), 'factory', 'agent-registry.json')}.`,
        'Break cross-repository requests into bounded tasks and route each only to its registered worker agent. Use RemoteTrigger with protocol="a2a" and the registered agent_card_url.',
        'Treat agent responses as proposals with evidence. Keep decisions and durable run state in the Workbench/control-plane contract; this local agent is not the system of record.',
        'Do not claim that A2A delegation occurred unless RemoteTrigger returned a task result.',
        'Summarize dependencies, conflicts, and evidence for the user.',
    ].join('\n'),
};

/**
 * Prepare PRD-122 workstation configuration. Agent routes are selected by
 * Workbench mode; this setup owns only the workstation OpenSandbox Compose service.
 */
export async function runSetup({ cwd, composeDir, dryRun = false, env = process.env, mode = 'local', compiledWorker = false, compiledOrchestrator = false, requestedOrchestratorPort = null }) {
    const projectRoot = path.resolve(cwd);
    const deployDir = composeDir;
    if (deployDir && !fs.existsSync(path.join(deployDir, 'docker-compose.yml'))) {
        throw new Error('Could not locate the authoritative bahulam-deploy-dashboard/docker-compose.yml. Pass --compose-dir.');
    }

    refuseHostedConfiguration({ projectRoot, env });

    const hash = projectHash(projectRoot);
    const workstationNetwork = deployDir ? `${path.basename(deployDir)}_default` : 'bridge';
    const serverToml = deployDir ? path.join(deployDir, 'config', 'opensandbox', 'server.toml') : null;
    const repoAgentDir = path.join(projectRoot, '.bahulam', 'agents');
    const factoryDir = path.join(projectRoot, '.bahulam', 'factory');
    const globalFactoryDir = path.join(bahulamHome(), 'factory');
    const globalAgentDir = path.join(bahulamHome(), 'agents');
    const registryPath = path.join(globalFactoryDir, 'agent-registry.json');
    const orchestratorPath = path.join(globalAgentDir, 'orchestrator.json');
    const orchestratorPlan = compiledOrchestrator ? null : planOrchestratorDefinition({ globalAgentDir, orchestratorPath });
    const configPath = path.join(factoryDir, 'config.json');
    const guidePath = path.join(factoryDir, 'README.md');
    const savedRegistry = fs.existsSync(registryPath) ? loadAgentRegistry(registryPath) : { agents: [] };
    const savedRepo = savedRegistry.agents.find(row => row.kind === 'repository' && row.project_hash === hash);
    if (savedRepo?.compiled_worker && !compiledWorker) {
        throw new Error('This root is using a compiled worker. Reinitialize it with --agent-spec-source and explicit approvals.');
    }
    const savedRoute = savedRepo?.routes?.[mode]
        || (savedRepo && (savedRepo.workbench_mode === mode || (!savedRepo.workbench_mode && !savedRepo.routes && mode === 'local'))
            ? savedRepo.agent_card_url
            : null);
    const savedPort = savedRoute ? Number(new URL(savedRoute).port) : null;
    const agentPort = savedPort || repoAgentPort(hash, mode);
    const savedOrchestrator = savedRegistry.agents.find(row => row.id === 'orchestrator' || row.id === 'workbench-orchestrator');
    if (savedOrchestrator?.compiled_worker && !compiledOrchestrator) {
        throw new Error('This profile uses a compiled orchestrator. Supply --orchestrator-spec-source.');
    }
    const savedOrchestratorRoute = savedOrchestrator?.routes?.[mode]
        || (savedOrchestrator?.workbench_mode === mode ? savedOrchestrator.agent_card_url : null);
    const savedOrchestratorPort = savedOrchestratorRoute ? Number(new URL(savedOrchestratorRoute).port) : null;
    const bootstrapPort = savedOrchestrator?.compiled_worker?.bootstrap_port ?? savedOrchestratorPort;
    if (requestedOrchestratorPort && bootstrapPort && requestedOrchestratorPort !== bootstrapPort) {
        throw new Error('This Workbench profile already uses orchestrator bootstrap port ' + bootstrapPort);
    }
    const orchestratorPort = compiledWorker
        ? savedOrchestratorPort || requestedOrchestratorPort || orchestratorAgentPort(mode)
        : orchestratorAgentPort(mode);

    const filePlans = orchestratorPlan ? [{
        file: orchestratorPath,
        content: orchestratorPlan.content,
        options: { preserveExisting: orchestratorPlan.preserveTarget ?? !orchestratorPlan.migrateLegacy },
    }] : [];
    if (serverToml) filePlans.push({
        file: serverToml,
        content: SERVER_TOML_TEMPLATE.replace('codekepler_default', workstationNetwork),
        options: { generatedMarkers: ['Generated by Bahulam Code workbench init', 'Generated by Bahulam Code factory init', 'generated by `factory init` (PRD-122 rev 3)'] },
    });
    const jsonPlans = [];

    for (const [filename, definition] of Object.entries(compiledWorker ? {} : GENERATED_AGENT_FILES)) {
        const file = path.join(repoAgentDir, filename);
        const content = `${JSON.stringify(definition, null, 2)}\n`;
        filePlans.push({ file, content, options: { preserveExisting: true } });
    }

    const registry = buildAgentRegistry({ projectRoot, hash, agentPort, existingPath: registryPath, mode, compiledWorker, orchestratorPort });
    jsonPlans.push({ file: registryPath, value: registry });

    const config = {
        schema: 'bahulam.factory.local/v1',
        repository: { root: projectRoot, hash },
        runtime: { package: '@bahulam/code', mode: 'host-process', transport: 'A2A JSON-RPC', protocol: '1.0' },
        agent_profiles: [
            { slug: 'worker', port: agentPort, scope: projectRoot },
            { slug: 'repo-explorer', scope: projectRoot, read_only: true },
        ],
        plugin_pins: [],
        orchestrator: 'global:orchestrator',
        registry: registryPath,
    };
    const existingConfig = !compiledWorker && fs.existsSync(configPath) ? readJson(configPath, 'factory config') : null;
    const mergedConfig = existingConfig
        ? { ...existingConfig, ...config, plugin_pins: Array.isArray(existingConfig.plugin_pins) ? existingConfig.plugin_pins : [] }
        : config;
    if (!compiledWorker) jsonPlans.push({ file: configPath, value: mergedConfig });

    const guide = renderSetupGuide({ projectRoot, agentPort, orchestratorPort, registryPath, orchestratorPath, mode });
    if (!compiledWorker) filePlans.push({ file: guidePath, content: guide, options: { generatedMarkers: ['# Generated by Bahulam Code workbench init', '# Generated by Bahulam Code factory init'] } });

    // Validate every output before the first mutation. A dry run follows the
    // same path but stops after this read-only preflight.
    for (const plan of filePlans) writeManagedFile(plan.file, plan.content, { ...plan.options, dryRun: true });
    for (const plan of jsonPlans) writeManagedJson(plan.file, plan.value, { dryRun: true });
    if (!dryRun) {
        const profiles = new Map([
            [orchestratorPath, 'orchestrator'],
            ...Object.keys(GENERATED_AGENT_FILES).map(filename => [path.join(repoAgentDir, filename), path.basename(filename, '.json')]),
        ]);
        const configuredProfiles = [];
        for (const plan of filePlans) {
            const existed = fs.existsSync(plan.file);
            const changed = writeManagedFile(plan.file, plan.content, plan.options);
            if (profiles.has(plan.file)) {
                configuredProfiles.push({ name: profiles.get(plan.file), action: changed ? (existed ? 'updated' : 'created') : 'preserved' });
            }
        }
        for (const plan of jsonPlans) writeManagedJson(plan.file, plan.value);
        if (orchestratorPlan?.migrateLegacy) {
            fs.renameSync(orchestratorPlan.legacyPath, orchestratorPlan.legacyBackupPath);
        }
        createRunJournal(`repo-${hash}`, 'init')('workbench.configured', { profiles: configuredProfiles });
    }
    const writes = [...filePlans.map(plan => plan.file), ...jsonPlans.map(plan => plan.file)];

    const agentCommands = [
        ...(!compiledWorker ? [`bahulam serve --local${mode === 'managed' ? ' --control-plane' : ''} --agent worker --port ${agentPort}`] : []),
        ...(!compiledOrchestrator ? [`bahulam serve --local${mode === 'managed' ? ' --control-plane' : ''} --agent orchestrator --port ${orchestratorPort}`] : []),
    ];

    return {
        projectRoot,
        projectHash: hash,
        deployDir,
        serverToml,
        repoAgentDir,
        registryPath,
        orchestratorPath,
        configPath,
        guidePath,
        agentPort,
        orchestratorPort,
        managedAgentPort: repoAgentPort(hash, 'managed'),
        repoAgentProfileCount: compiledWorker ? 1 : Object.keys(GENERATED_AGENT_FILES).length,
        repoA2AServerCount: 1,
        agentCommands,
        migrations: orchestratorPlan?.migrateLegacy ? [{ from: orchestratorPlan.legacyPath, to: orchestratorPlan.legacyBackupPath }] : [],
        writes,
        dryRun,
    };
}

export function findDeployDir(cwd) {
    let dir = path.resolve(cwd);
    for (let i = 0; i < 6; i++) {
        if (fs.existsSync(path.join(dir, 'docker-compose.yml')) && fs.existsSync(path.join(dir, 'config-kg-service'))) {
            return dir;
        }
        const sibling = path.join(dir, 'bahulam-deploy-dashboard');
        if (fs.existsSync(path.join(sibling, 'docker-compose.yml')) && fs.existsSync(path.join(sibling, 'config-kg-service'))) {
            return sibling;
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

function refuseHostedConfiguration({ projectRoot, env }) {
    const findings = [];
    const processVars = findPlatformVars(env);
    if (processVars.length) findings.push({ file: 'process environment', keys: processVars });

    for (const file of candidateEnvFiles(projectRoot)) {
        const keys = findPlatformVars(parseEnvFile(file));
        if (keys.length) findings.push({ file, keys });
    }

    if (findings.length) {
        const detail = findings.map(({ file, keys }) => `${file}: ${keys.join(', ')}`).join('; ');
        throw new Error(`Refusing local Workbench setup because hosted platform variables are present (${detail}). Remove them from the workstation setup environment and retry.`);
    }
}

function candidateEnvFiles(projectRoot) {
    const files = new Set([
        path.join(projectRoot, '.env'),
        path.join(projectRoot, '.env.local'),
    ]);
    return [...files].filter(file => fs.existsSync(file));
}

function buildAgentRegistry({ projectRoot, hash, agentPort, existingPath, mode = 'local', compiledWorker = false, orchestratorPort = null }) {
    const existing = fs.existsSync(existingPath) ? loadAgentRegistry(existingPath) : { schema: REGISTRY_SCHEMA, agents: [] };

    const repoId = hash;
    const others = existing.agents.filter(agent => !(
        (!compiledWorker && agent.kind === 'repository' && agent.project_hash === repoId)
        || ['workbench-orchestrator', 'orchestrator'].includes(agent.id)
    )).map(agent => agent.kind === 'repository' && agent.agent_slug === 'repo-worker'
        ? { ...agent, agent_slug: 'worker' }
        : agent);
    const previousRepo = existing.agents.find(agent => agent.kind === 'repository' && agent.project_hash === repoId);
    const previousRoutes = previousRepo ? withWorkbenchRoutes(previousRepo, mode).routes : {};
    const routes = {
        local: previousRoutes.local || workbenchCardUrl('127.0.0.1', repoAgentPort(hash, 'local')),
        managed: previousRoutes.managed || workbenchCardUrl('127.0.0.1', repoAgentPort(hash, 'managed')),
    };
    if (!previousRoutes[mode]) routes[mode] = workbenchCardUrl('127.0.0.1', agentPort);
    const endpoint = routes[mode] || workbenchCardUrl('127.0.0.1', agentPort);
    const collision = !compiledWorker && others.find(agent => agent.agent_card_url === endpoint);
    if (collision) throw new Error(`Repository A2A port collision: ${endpoint} is already assigned to ${collision.id}. Choose a different port or update that registry entry.`);
    const registry = {
        ...existing,
        schema: REGISTRY_SCHEMA,
        agents: others.map(row => withWorkbenchRoutes(row, mode)).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    };
    const previousOrchestrator = existing.agents.find(agent => ['orchestrator', 'workbench-orchestrator'].includes(agent.id));
    const previousOrchestratorRoutes = previousOrchestrator ? withWorkbenchRoutes(previousOrchestrator, mode).routes : {};
    const orchestratorRoutes = {
        local: previousOrchestratorRoutes.local || workbenchCardUrl('127.0.0.1', compiledWorker ? orchestratorPort : orchestratorAgentPort('local')),
        managed: previousOrchestratorRoutes.managed || workbenchCardUrl('127.0.0.1', orchestratorAgentPort('managed')),
    };
    upsertRegistryRow(registry, buildOrchestratorRow({
        port: Number(new URL(orchestratorRoutes[mode]).port),
        extra: {
            routes: orchestratorRoutes,
            workbench_mode: mode,
            ...(compiledWorker && previousOrchestrator?.host_pid ? { host_pid: previousOrchestrator.host_pid, started_at: previousOrchestrator.started_at } : {}),
            ...(compiledWorker && previousOrchestrator?.compiled_worker ? { compiled_worker: previousOrchestrator.compiled_worker } : {}),
        },
    }));
    if (!compiledWorker) upsertRegistryRow(registry, buildRepositoryRow({
        id: `repo-${repoId}`,
        projectRoot,
        projectHash: repoId,
        agentSlug: 'worker',
        endpoint,
        rootKind: 'repository',
        access: null,
        sandboxId: null,
        extra: { routes, workbench_mode: mode },
    }));
    emitRegistryRows(registry);
    return registry;
}

function planOrchestratorDefinition({ globalAgentDir, orchestratorPath }) {
    const defaultContent = `${JSON.stringify(ORCHESTRATOR_AGENT, null, 2)}\n`;
    const legacyPath = path.join(globalAgentDir, 'workbench-orchestrator.json');
    const hasTarget = fs.existsSync(orchestratorPath);
    let current = null;
    if (hasTarget) {
        try { current = JSON.parse(fs.readFileSync(orchestratorPath, 'utf8')); }
        catch { throw new Error(`Cannot update invalid orchestrator JSON: ${orchestratorPath}`); }
        if (current?.name !== 'orchestrator') {
            throw new Error(`Refusing to replace user-owned agent definition with the wrong slug: ${orchestratorPath}`);
        }
    }
    if (!fs.existsSync(legacyPath)) {
        return { content: defaultContent, migrateLegacy: false };
    }

    let legacy;
    try { legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8')); }
    catch { return { content: defaultContent, migrateLegacy: false }; }
    if (legacy?.name !== 'workbench-orchestrator' || legacy?.role !== 'coordinator') {
        return { content: defaultContent, migrateLegacy: false };
    }

    if (hasTarget) {
        const legacyBackupPath = nextLegacyBackupPath(legacyPath);
        return { content: defaultContent, migrateLegacy: true, preserveTarget: true, legacyPath, legacyBackupPath };
    }

    const migrated = {
        ...ORCHESTRATOR_AGENT,
        ...legacy,
        name: 'orchestrator',
        prompt: String(legacy.prompt || ORCHESTRATOR_AGENT.prompt)
            .replaceAll('workbench-orchestrator', 'orchestrator')
            .replaceAll('repo-worker', 'worker'),
    };
    const legacyBackupPath = nextLegacyBackupPath(legacyPath);
    return {
        content: `${JSON.stringify(migrated, null, 2)}\n`,
        legacyPath,
        legacyBackupPath,
        migrateLegacy: true,
    };
}

function nextLegacyBackupPath(legacyPath) {
    let backupPath = `${legacyPath}.legacy`;
    for (let suffix = 1; fs.existsSync(backupPath); suffix++) {
        backupPath = `${legacyPath}.legacy-${suffix}`;
    }
    return backupPath;
}

function renderSetupGuide({ projectRoot, agentPort, orchestratorPort, registryPath, orchestratorPath, mode }) {
    const modeArgs = `--local${mode === 'managed' ? ' --control-plane' : ''}`;
    return `# Generated by Bahulam Code workbench init\n\n` +
        `Repository: \`${projectRoot}\`\n\n` +
        `Workbench init starts and probes the repository agent and shared orchestrator. ` +
        `Use these commands if you need to restart either server manually:\n\n` +
        `\`\`\`sh\n` +
        `bahulam serve ${modeArgs} --agent worker --port ${agentPort}\n` +
        `\`\`\`\n\n` +
        `Start the single workstation Workbench coordinator from your chosen workspace directory (separate terminal):\n\n` +
        `\`\`\`sh\n` +
        `bahulam serve ${modeArgs} --agent orchestrator --port ${orchestratorPort}\n` +
        `\`\`\`\n\n` +
        `The local registry is \`${registryPath}\`; each repository initialization adds or updates one worker entry. ` +
        `The single orchestrator definition is installed at \`${orchestratorPath}\`. Agent servers bind to loopback by default. ` +
        `A2A delegation uses RemoteTrigger; durable Workbench state and authorization remain outside these local processes.\n`;
}

function writeManagedFile(file, content, { generatedMarkers = [], preserveExisting = false, dryRun = false } = {}) {
    if (fs.existsSync(file)) {
        const current = fs.readFileSync(file, 'utf8');
        if (current === content) return false;
        if (preserveExisting) return false;
        if (!generatedMarkers.some(marker => current.includes(marker))) {
            throw new Error(`Refusing to overwrite user-owned configuration: ${file}`);
        }
    }
    if (dryRun) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(file, content);
    return true;
}

function writeManagedJson(file, next, { dryRun = false } = {}) {
    const content = `${JSON.stringify(next, null, 2)}\n`;
    if (fs.existsSync(file)) {
        let current;
        try { current = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch { throw new Error(`Cannot update invalid JSON: ${file}`); }
        if (JSON.stringify(current) === JSON.stringify(next)) return false;
    }
    if (dryRun) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWrite(file, content);
    return true;
}

function readJson(file, label) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw new Error(`Cannot update invalid ${label} JSON: ${file}`); }
}

function atomicWrite(file, content) {
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, file);
}

export const SERVER_TOML_TEMPLATE = `# Generated by Bahulam Code workbench init (PRD-122 rev 4).\n# OpenSandbox is published on host loopback only by the workstation Compose profile.\n\n[server]\nhost = "0.0.0.0"\nport = 8080\nmax_sandbox_timeout_seconds = 86400\n\n[proxy]\nresolve_internal = true\n\n[log]\nlevel = "INFO"\n\n[runtime]\ntype = "docker"\nexecd_image = "opensandbox/execd:v1.1.0"\n\n[storage]\nallowed_host_paths = ["/tmp/opensandbox-workspace"]\nvolume_default_size = "1Gi"\n\n[store]\ntype = "sqlite"\npath = "~/.opensandbox/opensandbox.db"\n\n[docker]\nnetwork_mode = "codekepler_default"\nport_range_min = 40000\nport_range_max = 60000\ndrop_capabilities = ["AUDIT_WRITE", "MKNOD", "NET_ADMIN", "NET_RAW", "SYS_ADMIN", "SYS_MODULE", "SYS_PTRACE", "SYS_TIME", "SYS_TTY_CONFIG"]\nno_new_privileges = true\napparmor_profile = ""\npids_limit = 4096\nseccomp_profile = ""\n\n[ingress]\nmode = "direct"\n\n[egress]\nimage = "opensandbox/egress:v1.1.7"\nmode = "dns"\nreadiness_timeout_seconds = 30.0\n\n[renew_intent]\nenabled = false\nmin_interval_seconds = 60\n`;
