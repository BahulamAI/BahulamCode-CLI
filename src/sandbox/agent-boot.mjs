import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Agent boot/spawn helper (Q9): a MINIMAL spawn helper — no supervision
 * daemon. Spawns `bahulam serve` processes for the generated agents
 * (orchestrator 8777 + worker hashport), probes their agent cards, and
 * reports probe facts for the A-record / `workbench status` surface.
 */

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function serveEntryPath() {
    return path.join(CLI_ROOT, 'src', 'terminal', 'main.mjs');
}

export function agentCardUrl({ host = '127.0.0.1', port, }) {
    return `http://${host}:${port}/.well-known/agent-card.json`;
}

/**
 * Spawn one `bahulam serve` process (returns immediately; no supervision).
 * @returns {{child, pid, agent, port, host, stopped: Promise<{code, signal}>}}
 */
export function spawnServeProcess({
    agent, port, host = '127.0.0.1', cwd = CLI_ROOT,
    args = [], env = process.env, log = () => {}, detached = false,
}) {
    if (!agent) throw new Error('spawnServeProcess requires an agent slug.');
    const child = spawn(process.execPath, [
        serveEntryPath(), 'serve', '--agent', String(agent), '--port', String(port), '--host', host,
        ...args,
    ], {
        cwd,
        env,
        detached,
        stdio: detached ? 'ignore' : ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    const stopped = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    if (!detached) {
        child.stdout.on('data', chunk => log({ stream: 'stdout', text: chunk.toString('utf8') }));
        child.stderr.on('data', chunk => log({ stream: 'stderr', text: chunk.toString('utf8') }));
    } else {
        child.unref();
    }
    return { child, stopped, pid: child.pid, agent, port, host };
}

/**
 * Probe one agent card endpoint. Results only — never tokens or credentials.
 * @returns {Promise<{ok, httpStatus, error?, name?, skills?, capabilities?}>}
 */
export async function probeAgentCard(url, { timeoutMs = 5_000, fetchImpl = fetch } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchImpl(url, { signal: controller.signal, redirect: 'error' });
        const httpStatus = res.status;
        if (httpStatus === 401) return { ok: false, httpStatus, error: 'unauthenticated (peer token required)' };
        if (httpStatus < 200 || httpStatus >= 300) return { ok: false, httpStatus, error: `agent card returned HTTP ${httpStatus}` };
        let card = null;
        try { card = await res.json(); } catch { return { ok: false, httpStatus, error: 'agent card is not valid JSON' }; }
        return {
            ok: true,
            httpStatus,
            name: typeof card.name === 'string' ? card.name : null,
            skills: Array.isArray(card.skills) ? card.skills : [],
            capabilities: card.capabilities && typeof card.capabilities === 'object' ? card.capabilities : null,
            local: Array.isArray(card.capabilities?.extensions) && card.capabilities.extensions.includes('workbench:local'),
            managed: Array.isArray(card.capabilities?.extensions) && card.capabilities.extensions.includes('workbench:managed'),
        };
    } catch (error) {
        if (error?.name === 'AbortError') return { ok: false, httpStatus: null, error: `probe timed out after ${timeoutMs}ms` };
        return { ok: false, httpStatus: null, error: error?.message || String(error) };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Start the generated agents for a workstation root (AC-2 Q9 integration):
 * one orchestrator on 8777 and one worker on the repo hashport. Probes every
 * card before reporting success. Caller owns teardown (AC-B3 is the loop's).
 */
export async function startGeneratedAgents({
    orchestratorPort = 8777, workerPort, cwd = CLI_ROOT, orchestratorCwd = cwd, workerCwd = cwd, host = '127.0.0.1',
    extraArgs = ['--local'], env = process.env, probe = probeAgentCard, log = () => {}, detached = false,
    startupTimeoutMs = 30_000, probeIntervalMs = 500,
    spawnProcess = spawnServeProcess, assertPortsAvailable = assertAgentPortsAvailable,
}) {
    if (!workerPort) throw new Error('startGeneratedAgents requires workerPort.');
    const targets = [
        { agent: 'orchestrator', port: orchestratorPort },
        { agent: 'worker', port: workerPort },
    ];
    const probes = [];
    const requireManaged = extraArgs.includes('--control-plane');
    for (const target of targets) {
        const url = agentCardUrl({ host, port: target.port });
        const card = await probe(url);
        const cardMatches = card.ok && card.name === `Bahulam agent:${target.agent}`;
        const local = card.local === true;
        if (card.ok && cardMatches && local && (card.managed === true) !== requireManaged) {
            const runningMode = card.managed === true ? 'Managed' : 'Local';
            const requestedMode = requireManaged ? 'Managed' : 'Local';
            throw new Error(`Workbench agent on ${host}:${target.port} is running in ${runningMode} mode, but this setup uses ${requestedMode} mode. Stop the old agent, then rerun workbench init.`);
        }
        probes.push({
            ...target,
            httpStatus: card.httpStatus,
            ok: cardMatches && local,
            error: cardMatches && !local ? 'agent is running without --local' : (card.error ?? null),
        });
    }
    // The orchestrator is shared across repos, while each repo has its own
    // worker port. A second `workbench init` therefore commonly finds the
    // orchestrator already running and must start only the new repo worker.
    const missingTargets = targets.filter(target => !probes.find(result => result.agent === target.agent)?.ok);
    if (missingTargets.length === 0) return { processes: [], probes, reused: true };
    const stale = probes.find(result => result.error === 'agent is running without --local');
    if (stale) {
        throw new Error(`Workbench agent on ${host}:${stale.port} is running without --local. Stop that old agent, then rerun workbench init.`);
    }
    await assertPortsAvailable(missingTargets.map(target => target.port), host);

    const processes = missingTargets.map(target => spawnProcess({
        ...target,
        host,
        cwd: target.agent === 'worker' ? workerCwd : orchestratorCwd,
        args: extraArgs,
        env,
        log,
        detached,
    }));
    for (const proc of processes) {
        const url = agentCardUrl({ host, port: proc.port });
        let card = null;
        const attempts = Math.max(1, Math.ceil(startupTimeoutMs / probeIntervalMs));
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            card = await probe(url);
            if (card.ok && card.name === `Bahulam agent:${proc.agent}` && card.local === true) break;
            if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, probeIntervalMs));
        }
        const expected = card.ok && card.name === `Bahulam agent:${proc.agent}` && card.local === true;
        const index = probes.findIndex(result => result.agent === proc.agent);
        probes[index] = { agent: proc.agent, pid: proc.pid, port: proc.port, httpStatus: card.httpStatus, ok: expected, error: expected ? null : (card.error ?? `unexpected agent card name: ${card.name ?? 'missing'}`) };
        if (!expected) {
            for (const other of processes) { try { other.child.kill('SIGINT'); } catch { /* already gone */ } }
            throw new Error(`Agent card probe failed for ${proc.agent} on ${url}: ${probes[index].error || 'expected a local Workbench agent started with --local'}`);
        }
    }
    return { processes, probes, reused: false };
}

async function assertAgentPortsAvailable(ports, host) {
    for (const port of ports) {
        await new Promise((resolve, reject) => {
            const server = createServer();
            server.once('error', error => reject(new Error(`Workbench agent port ${host}:${port} is occupied but did not return its expected Agent Card (${error.code || error.message}).`)));
            server.listen({ host, port, exclusive: true }, () => server.close(resolve));
        });
    }
}
