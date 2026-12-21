export const WORKBENCH_MODES = Object.freeze(['local', 'managed']);

const LOCAL_REPO_PORT_BASE = 20_000;
const LOCAL_REPO_PORT_SPAN = 20_000;
const MANAGED_REPO_PORT_BASE = 61_000;
const MANAGED_REPO_PORT_SPAN = 4_000;

export function repoAgentPort(hash, mode = 'local') {
    const value = Number.parseInt(String(hash).slice(0, 8), 16);
    if (!Number.isFinite(value)) throw new Error('A repository hash is required to allocate its Workbench route.');
    if (!WORKBENCH_MODES.includes(mode)) throw new Error(`Invalid Workbench mode: ${mode}`);
    if (mode === 'managed') return MANAGED_REPO_PORT_BASE + (value % MANAGED_REPO_PORT_SPAN);
    return LOCAL_REPO_PORT_BASE + (value % LOCAL_REPO_PORT_SPAN);
}

export function orchestratorAgentPort(mode = 'local') {
    if (!WORKBENCH_MODES.includes(mode)) throw new Error(`Invalid Workbench mode: ${mode}`);
    return mode === 'managed' ? 8778 : 8777;
}

export function workbenchCardUrl(host, port) {
    return `http://${host}:${port}/.well-known/agent-card.json`;
}

/** Add both mode-specific routes and select the active route, migrating old single-route rows in place. */
export function withWorkbenchRoutes(row, mode = 'local', { host = '127.0.0.1' } = {}) {
    if (!WORKBENCH_MODES.includes(mode)) throw new Error(`Invalid Workbench mode: ${mode}`);
    const routes = { ...(row.routes || {}) };
    const priorMode = row.workbench_mode === 'managed' || row.managed === true ? 'managed' : 'local';
    if (!routes[priorMode] && row.agent_card_url) routes[priorMode] = row.agent_card_url;

    if (row.kind === 'orchestrator' || row.id === 'orchestrator' || row.id === 'workbench-orchestrator') {
        routes.local ??= workbenchCardUrl(host, orchestratorAgentPort('local'));
        routes.managed ??= workbenchCardUrl(host, orchestratorAgentPort('managed'));
    } else if (row.project_hash) {
        routes.local ??= workbenchCardUrl(host, repoAgentPort(row.project_hash, 'local'));
        routes.managed ??= workbenchCardUrl(host, repoAgentPort(row.project_hash, 'managed'));
    }

    const agentCardUrl = routes[mode] || row.agent_card_url;
    return { ...row, routes, workbench_mode: mode, agent_card_url: agentCardUrl };
}

export function activateWorkbenchRoutes(registry, mode = 'local') {
    return {
        ...registry,
        agents: registry.agents.map(row => withWorkbenchRoutes(row, mode)),
    };
}
