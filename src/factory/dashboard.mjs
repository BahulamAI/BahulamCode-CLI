import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { bahulamHome } from '../core/paths.mjs';
import { readWorkbenchRegistry } from '../tools/remote-trigger.mjs';
import { readRecentRunEvents, readWorkbenchRunState } from './run-journal.mjs';
import { readWorkbenchPeerToken } from './peer-auth.mjs';
import { resolveAgentTools } from '../core/code-profile.mjs';
import { SkillsLoader } from '../skills/loader.mjs';
import { loadSettings } from '../config/settings.mjs';
import { PluginRegistry } from '../plugins/registry.mjs';
import { createControlPlaneHttpAdapter } from '../a2a/control-plane-client.mjs';
import { readWorkstationConfig } from './workstation-config.mjs';

const staticFiles = {
    '/': ['dashboard.html', 'text/html; charset=utf-8'],
    '/dashboard.css': ['dashboard.css', 'text/css; charset=utf-8'],
    '/dashboard.js': ['dashboard.js', 'text/javascript; charset=utf-8'],
};

let inventoryCache;

async function configuredCapabilities(registry) {
    const roots = [...new Set(registry.map(agent => agent.project_root || bahulamHome()))];
    const key = JSON.stringify(roots);
    if (!inventoryCache || inventoryCache.key !== key || inventoryCache.refreshAt < Date.now()) {
        const plugins = new PluginRegistry().scan();
        const available = await Promise.all(roots.map(async cwd => {
            const settings = await loadSettings({ cwd });
            return {
                root: cwd,
                skills: new SkillsLoader().load(cwd).list().map(skill => skill.name),
                mcpServers: Object.keys(settings.mcpServers || {}),
            };
        }));
        const byRoot = Object.fromEntries(available.map(item => [item.root, { skills: item.skills, mcpServers: item.mcpServers }]));
        inventoryCache = {
            key, refreshAt: Date.now() + 30000,
            data: {
                skills: [...new Set(available.flatMap(item => item.skills))].sort(),
                mcpServers: [...new Set([...available.flatMap(item => item.mcpServers), ...plugins.listMcpServers().map(server => server.name)])].sort(),
                byRoot,
            },
        };
    }
    return inventoryCache.data;
}

async function profile(file) {
    try {
        const data = JSON.parse(await readFile(file, 'utf8'));
        const strings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
        return {
            name: data.name,
            role: data.role,
            ...(data.profile ? { profile: data.profile } : {}),
            tools: resolveAgentTools(data),
            capabilities: strings(data.capabilities),
        };
    } catch { return null; }
}

function localCardUrl(cardUrl) {
    const url = new URL(cardUrl);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
        || url.pathname !== '/.well-known/agent-card.json' || url.search || url.hash) return null;
    return url;
}

async function availability(cardUrl) {
    try {
        const url = localCardUrl(cardUrl);
        if (!url) return 'unverified';
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(900) });
        if (!response.ok) return 'unavailable';
        const card = await response.json();
        return card.name && Array.isArray(card.supportedInterfaces) ? 'online' : 'unverified';
    } catch { return 'unavailable'; }
}

async function lookupTask(agentId, taskId) {
    const events = readRecentRunEvents().filter(event => event.agentId === agentId && event.taskId === taskId);
    if (!events.length) {
        return { status: 'unobserved' };
    }
    const saved = events.findLast(event => event.kind === 'review.result' && event.result);
    const unavailable = status => saved ? {
        status: 'found', source: 'journal', runId: saved.runId, contextId: saved.contextId,
        artifacts: [{ id: saved.artifactId, name: 'Recorded review evidence', text: JSON.stringify(saved.result, null, 2), truncated: false }],
    } : { status };
    const agent = readWorkbenchRegistry().find(entry => entry.id === agentId);
    if (!agent) return unavailable('unregistered');
    const route = events[0].mode === 'managed' ? 'managed' : 'local';
    const url = localCardUrl(agent.routes?.[route] || agent.agent_card_url);
    const token = readWorkbenchPeerToken();
    if (!url || !token) return unavailable('unavailable');
    try {
        const response = await fetch(url.origin, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0', 'X-Bahulam-Workbench-Peer': token },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: taskId } }),
            redirect: 'error',
            signal: AbortSignal.timeout(2500),
        });
        if (!response.ok) return unavailable('unavailable');
        const { result, error } = await response.json();
        if (error?.code === -32001) return unavailable('missing');
        if (result?.id !== taskId) return unavailable('unavailable');
        const artifacts = (result.artifacts ?? []).slice(0, 10).map(artifact => {
            const output = (artifact.parts ?? []).map(part => part.text ?? part.content?.value)
                .filter(value => typeof value === 'string').join('\n');
            return { id: artifact.artifactId, name: artifact.name, text: output.slice(0, 12000), truncated: output.length > 12000 };
        });
        return artifacts.length || !saved ? { status: 'found', contextId: result.contextId, artifacts } : unavailable('missing');
    } catch {
        return unavailable('unavailable');
    }
}

async function snapshot() {
    let registry;
    try { registry = readWorkbenchRegistry(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; registry = []; }
    const agents = await Promise.all(registry.map(async entry => {
        const worker = entry.kind === 'repository';
        const agentDir = worker ? path.join(entry.project_root, '.bahulam', 'agents') : path.join(bahulamHome(), 'agents');
        const profiles = await Promise.all((worker ? ['worker', 'repo-explorer'] : ['orchestrator'])
            .map(slug => profile(path.join(agentDir, `${slug}.json`))));
        return { id: entry.id, kind: entry.kind, repo: worker ? path.basename(entry.project_root) : null,
            projectRoot: worker ? entry.project_root : null,
            cardUrl: entry.agent_card_url, availability: await availability(entry.agent_card_url), profiles: profiles.filter(Boolean) };
    }));
    return { agents, events: readRecentRunEvents(), capabilities: await configuredCapabilities(registry),
        journalDirectory: path.join(bahulamHome(), 'factory', 'observability'),
        observedAt: new Date().toISOString() };
}

export async function runWorkbenchDashboard(args = []) {
    const port = args.length === 0 ? 8799 : Number(args[1]);
    if (args.length && (args.length !== 2 || args[0] !== '--port' || !Number.isInteger(port) || port < 1024 || port > 65535)) {
        throw new Error('Usage: bahulam workbench dashboard [--port <1024–65535>]');
    }
    const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    const server = createServer(async (req, res) => {
        if (!origins.has(`http://${req.headers.host}`) || (req.headers.origin && !origins.has(req.headers.origin))) {
            res.writeHead(403).end(); return;
        }
        if (req.method !== 'GET') { res.writeHead(405).end(); return; }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'");
        try {
            const requestUrl = new URL(req.url, 'http://127.0.0.1');
            if (requestUrl.pathname === '/api/workbench/task') {
                const data = await lookupTask(requestUrl.searchParams.get('agent'), requestUrl.searchParams.get('id'));
                res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
            } else if (requestUrl.pathname === '/api/workbench/run') {
                const runId = requestUrl.searchParams.get('id');
                if (!runId || !/^[a-zA-Z0-9_.:@+-]{1,160}$/.test(runId)) {
                    res.writeHead(400).end();
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(readWorkbenchRunState(runId)));
            } else if (requestUrl.pathname === '/api/control-plane/workbench') {
                const config = readWorkstationConfig();
                if (config.control_plane?.enabled !== true) {
                    const data = { enabled: false, message: 'Run bahulam workbench init --managed to sync roots and register managed agents.' };
                    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
                    return;
                }
                try {
                    const inventory = await createControlPlaneHttpAdapter().getWorkbenchInventory();
                    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ enabled: true, inventory }));
                } catch (error) {
                    const data = { enabled: true, error: error.message };
                    res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
                }
            } else if (req.url === '/api/workbench') {
                const data = await snapshot();
                res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
            } else if (Object.hasOwn(staticFiles, requestUrl.pathname)) {
                const [file, contentType] = staticFiles[requestUrl.pathname];
                const content = await readFile(new URL(file, import.meta.url));
                res.writeHead(200, { 'Content-Type': contentType }).end(content);
            } else res.writeHead(404).end();
        } catch {
            res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"Unable to read the Workbench registry or event journal."}');
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
    });
    console.log(`Workbench observability: http://127.0.0.1:${port}/`);
    return server;
}
