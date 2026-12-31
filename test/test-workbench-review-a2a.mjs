import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createControlPlaneHttpAdapter, createManagedDispatch, getWorkbenchInventory, syncWorkbenchRoots } from '../src/a2a/control-plane-client.mjs';
import { runA2AServer } from '../src/a2a/serve.mjs';
import { runWorkbenchDashboard } from '../src/factory/dashboard.mjs';
import { createRunJournal, readWorkbenchRunState } from '../src/factory/run-journal.mjs';
import { ensureWorkbenchPeerToken } from '../src/factory/peer-auth.mjs';
import { RemoteTriggerTool } from '../src/tools/remote-trigger.mjs';
import { startLocalWorkspaceService } from '../src/local-service/server.mjs';
import { createLocalWorkspaceSession, touchLocalWorkspaceSession } from '../src/local-service/session-store.mjs';

const close = server => new Promise(resolve => server.close(resolve));
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const cardUrl = port => `http://127.0.0.1:${port}/.well-known/agent-card.json`;
const cliEntry = fileURLToPath(new URL('../src/terminal/main.mjs', import.meta.url));
const runCli = promisify(execFile);

function callTool(name, args) {
    return { tool_calls: [{ id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

test('Workbench attributes an in-worker plugin call and gates a pinned two-repo review', async t => {
    const home = await fs.mkdtemp(path.join(tmpdir(), 'bahulam-review-test-'));
    const originalCwd = process.cwd();
    const originalEnv = { ...process.env };
    const servers = [];
    t.after(async () => {
        process.chdir(originalCwd);
        for (const key of ['BAHULAM_HOME', 'BAHULAM_GATEWAY_URL', 'BAHULAM_CONTROL_PLANE_URL', 'B0_TOKEN']) {
            if (originalEnv[key] === undefined) delete process.env[key];
            else process.env[key] = originalEnv[key];
        }
        await Promise.all(servers.filter(server => server.listening).map(close));
        await fs.rm(home, { recursive: true, force: true });
    });

    const installedPlugin = process.env.BAHULAM_TEST_HELLO_PLUGIN;
    const greeting = installedPlugin ? 'Hello, Sunitha! Welcome to Bahulam plugins.' : 'Hello, Sunitha!';
    let onWaitingRequest;
    const gateway = createServer(async (req, res) => {
        if (req.url === '/api/billing/internal/whoami') {
            const allowed = req.headers.authorization === 'Bearer fixture-gateway-token'
                && req.headers['x-internal-token'] === 'fixture-internal-token';
            res.writeHead(allowed ? 200 : 401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(allowed ? { user_id: 'review-test-owner' } : {}));
            return;
        }
        let body = '';
        for await (const chunk of req) body += chunk;
        const { tools, messages } = JSON.parse(body);
        if (messages.some(message => typeof message.content === 'string' && message.content.includes('wait for cancellation fixture'))) {
            onWaitingRequest?.();
            setTimeout(() => { if (!res.destroyed) res.end('{}'); }, 3000).unref();
            return;
        }
        const last = messages.at(-1);
        const names = (tools || []).map(tool => tool.function.name);
        let message;
        if (!names.length) {
            const input = JSON.parse(last.content);
            if (input.docs && input.backend) {
                assert.ok(input.docs.matched && input.backend.matched);
                assert.ok(input.docs.excerpt.includes(input.docs.claim) && input.backend.excerpt.includes(input.backend.claim));
                message = { content: 'Docs resumed with pinned backend evidence.' };
            } else {
                assert.match(input.request, /two-repo review/i);
                const get = repository => input.candidates.find(row => row.repository === repository).workerId;
                message = { content: JSON.stringify({ checks: [
                    { workerId: get('repo-docs'), path: 'guide.md', contains: 'GET /health' },
                    { workerId: get('repo-backend'), path: 'endpoints.txt', contains: 'GET /health' },
                ] }) };
            }
        } else if (last.role === 'tool' && names.includes('word_count')) {
            message = { content: 'The pinned claim contains two words.' };
        } else if (last.role === 'tool') {
            message = { content: last.content.includes(greeting) ? greeting : 'Missing greeting result' };
        } else if (names.includes('delegate')) {
            message = callTool('delegate', { ...(installedPlugin ? { agent: 'greeter' } : {}),
                plugin_tools: ['hello'], structured: true, instruction: 'Call hello to greet Sunitha.' });
        } else if (names.includes('word_count')) {
            assert.deepEqual(names, ['word_count']);
            message = callTool('word_count', { text: 'Pinned evidence' });
        } else {
            message = callTool('hello', { name: 'Sunitha' });
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] }));
    });
    servers.push(gateway);
    process.env.BAHULAM_HOME = home;
    process.env.B0_TOKEN = 'fixture-gateway-token';
    process.env.BAHULAM_GATEWAY_URL = `http://127.0.0.1:${await listen(gateway)}/v1`;
    ensureWorkbenchPeerToken();
    const previousProcess = createRunJournal('previous-test-agent', 'managed');
    previousProcess('task.started', { runId: 'interrupted-run', taskId: 'interrupted-task' });
    previousProcess('review.step', { runId: 'interrupted-run', taskId: 'interrupted-task', stepId: 'docs-resume', state: 'waiting' });
    createRunJournal('previous-test-agent', 'managed')('agent.online');
    const interrupted = readWorkbenchRunState('interrupted-run');
    assert.equal(interrupted.tasks[0].state, 'interrupted');
    assert.equal(interrupted.steps[0].state, 'interrupted');

    const plugin = path.join(home, 'plugins', 'hello-world');
    if (installedPlugin) {
        await fs.cp(installedPlugin, plugin, { recursive: true });
    } else {
        await fs.mkdir(plugin, { recursive: true });
        await fs.writeFile(path.join(plugin, 'plugin.json'), JSON.stringify({
            apiVersion: 'bahulam.plugin/1', kind: 'Plugin', metadata: { name: 'hello-world', version: '1.0.0' },
            config: { workspace: './workspace.yaml', tools: [{ name: 'hello', description: 'Greet a user', tool: './hello.mjs',
                parameters: { type: 'object', properties: { name: { type: 'string' } } } },
            { name: 'word_count', description: 'Count words', tool: './word-count.mjs',
                parameters: { type: 'object', properties: { text: { type: 'string' } } } }] },
        }));
        await fs.writeFile(path.join(plugin, 'workspace.yaml'), [
            'apiVersion: agent.framework/v1', 'kind: SingleAgent', 'metadata:', '  slug: hello-greeter',
            '  name: Hello Greeter', 'agent:', '  system_prompt: Count the words.', 'tools:', '  - word_count',
        ].join('\n'));
        await fs.writeFile(path.join(plugin, 'hello.mjs'),
            "export async function call({ name }) { return { success: true, output: { message: 'Hello, ' + name + '!' } }; }");
        await fs.writeFile(path.join(plugin, 'word-count.mjs'),
            "export async function call({ text }) { return { success: true, output: { words: text.trim().split(/ +/).length } }; }");
    }

    const entries = [];
    for (const [id, filename] of [['orchestrator', null], ['repo-docs', 'guide.md'], ['repo-backend', 'endpoints.txt']]) {
        const root = path.join(home, id);
        const profiles = path.join(root, '.bahulam', 'agents');
        await fs.mkdir(profiles, { recursive: true });
        const reserved = createServer();
        const port = await listen(reserved);
        servers.push(reserved);
        const agent = filename ? 'worker' : 'orchestrator';
        let revision;
        if (filename) {
            await fs.writeFile(path.join(profiles, 'worker.json'), JSON.stringify({ name: 'worker', tools: ['delegate'] }));
            await fs.writeFile(path.join(profiles, 'reviewer.json'), JSON.stringify({ name: 'reviewer', tools: ['word_count', 'workbench_run_status'] }));
            if (id === 'repo-docs') {
                await fs.writeFile(path.join(profiles, 'greeter.json'), JSON.stringify({ name: 'greeter', tools: ['hello'] }));
            }
            const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
            git('init', '-q');
            await fs.writeFile(path.join(root, filename), 'Description\nGET /health\n');
            git('add', '--', filename);
            git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Pinned fixture');
            revision = git('rev-parse', 'HEAD');
            await fs.writeFile(path.join(root, filename), 'Uncommitted change\n');
        }
        entries.push({ id, kind: filename ? 'repository' : 'orchestrator', agent_slug: agent, root_kind: 'repository', access: 'read-only',
            project_root: await fs.realpath(root), agent_card_url: cardUrl(port), port, reserved, revision, filename });
    }
    await fs.writeFile(path.join(home, 'factory', 'agent-registry.json'), JSON.stringify({ agents: entries }));
    await fs.writeFile(path.join(home, 'factory', 'workstation.json'), JSON.stringify({ control_plane: { enabled: false } }));
    for (const entry of entries) {
        await close(entry.reserved);
        process.chdir(entry.project_root);
        entry.server = await runA2AServer({ agent: entry.agent_slug, port: entry.port, local: true, emit() {} });
        servers.push(entry.server);
    }
    const reservedDashboard = createServer();
    const dashboardPort = await listen(reservedDashboard);
    await close(reservedDashboard);
    const dashboard = await runWorkbenchDashboard(['--port', String(dashboardPort)]);
    servers.push(dashboard);
    const dashboardUrl = `http://127.0.0.1:${dashboardPort}/api/workbench`;
    const endpoint = entries[0].agent_card_url;
    const send = input => RemoteTriggerTool.call({ endpoint, protocol: 'a2a', timeout: 15_000, ...input });

    const greeted = await send({ task: 'Delegate to the greeter and return their greeting.', delegateTo: 'repo-docs' });
    assert.match(greeted, /Hello, Sunitha!/);
    const trace = async () => (await (await fetch(dashboardUrl)).json()).events;
    const events = await trace();
    const hello = events.find(event => event.kind === 'tool.finished' && event.tool === 'hello');
    assert.ok(hello?.success);
    assert.equal(hello.plugin, 'hello-world');
    assert.equal(hello.subagent, 'greeter');
    assert.ok(hello.runId && hello.subagentRunId && hello.parentTaskId);
    assert.ok(events.some(event => event.kind === 'subagent.completed' && event.subagentRunId === hello.subagentRunId && event.runId === hello.runId));
    assert.ok(events.some(event => event.kind === 'handoff.sent' && event.taskId === hello.parentTaskId && event.runId === hello.runId));
    const result = await (await fetch(`${dashboardUrl}/task?agent=repo-docs&id=${hello.taskId}`)).json();
    assert.equal(result.artifacts[0].text, greeting);
    const structured = await send({ task: 'Delegate to a specialist that can use hello and return the greeting.',
        delegateTo: 'repo-docs', structured: true });
    assert.equal(structured.schema, 'bahulam.workbench.handoff/v1');
    assert.deepEqual(structured.findings, [greeting]);
    assert.equal(structured.specialists[0].agent, 'greeter');
    assert.equal(structured.specialists[0].runId, structured.runId);
    assert.equal(structured.specialists[0].pluginCalls[0].plugin, 'hello-world');

    const checks = entries.slice(1).map(entry => ({
        repository: entry.project_root, capability: 'repository.inspect',
        path: entry.filename, revision: entry.revision, contains: 'GET /health',
    }));
    const task = JSON.stringify({ checks: checks.map(check => ({ ...check, specialist: {
        agent: 'reviewer', pluginTools: ['word_count'], instruction: 'Use word_count to review the pinned claim.',
    } })) });
    const plan = path.join(home, 'review-plan.json');
    await fs.writeFile(plan, task);
    const { stdout: review } = await runCli(process.execPath, [cliEntry, 'workbench', 'review', plan], { timeout: 20_000, windowsHide: true });
    assert.match(review, /all-checks-matched/);
    assert.equal((await trace()).filter(event => event.kind === 'review.evidence' && event.evidenceMatched).length, 2);
    assert.match(review, /"line": 2/);
    const reviewTaskId = review.match(/^A2A task ([\w-]+)/)?.[1];
    const reviewEvents = (await trace()).filter(event => event.taskId === reviewTaskId);
    assert.deepEqual(reviewEvents.find(event => event.stepId === 'synthesis' && event.state === 'queued').dependsOn,
        ['evidence-1', 'evidence-2']);
    assert.ok(reviewEvents.filter(event => event.kind.startsWith('review.')).every(event => event.runId === reviewTaskId));
    const reviewState = await (await fetch(`${dashboardUrl}/run?id=${reviewTaskId}`)).json();
    assert.equal(reviewState.steps.find(step => step.stepId === 'synthesis').state, 'completed');
    assert.ok(reviewState.tasks.some(task => task.parentTaskId === reviewTaskId && task.agentId === 'repo-backend'));
    assert.deepEqual(new Set(reviewState.specialists.map(specialist => specialist.agentId)), new Set(['repo-docs', 'repo-backend']));
    const reviewTools = (await trace()).filter(event => event.runId === reviewTaskId && event.kind === 'tool.finished' && event.tool === 'word_count');
    assert.equal(reviewTools.length, 2);
    assert.ok(reviewTools.every(event => event.subagent === 'reviewer' && event.plugin === 'hello-world' && event.success));
    const prompt = 'Run a two-repo review: in repo-docs verify guide.md contains GET /health; in repo-backend verify endpoints.txt contains GET /health.';
    const { stdout: promptReview } = await runCli(process.execPath, [cliEntry, '--print', prompt], { timeout: 20_000, windowsHide: true });
    const promptRunId = promptReview.match(/^A2A task ([\w-]+)/)?.[1];
    assert.ok(promptRunId);
    const promptEvents = (await trace()).filter(event => event.runId === promptRunId);
    assert.equal(promptEvents.find(event => event.kind === 'review.planned').evidenceCount, 2);
    assert.equal(promptEvents.filter(event => event.kind === 'tool.finished' && event.tool === 'word_count'
        && event.plugin === 'hello-world' && event.subagent === 'hello-greeter' && event.success).length, 2);

    const cancellation = new AbortController();
    const waiting = new Promise(resolve => { onWaitingRequest = resolve; });
    const canceling = send({ task: 'wait for cancellation fixture', delegateTo: 'repo-docs', signal: cancellation.signal });
    await Promise.race([waiting, canceling.then(result => { throw new Error(`Worker did not enter the cancellation fixture: ${result}`); })]);
    cancellation.abort();
    assert.match(await canceling, /canceled/);
    let canceled = [];
    for (let i = 0; i < 25 && canceled.length < 2; i++) {
        await delay(80);
        canceled = (await trace()).filter(event => event.kind === 'task.canceled');
    }
    assert.deepEqual(new Set(canceled.map(event => event.agentId)), new Set(['orchestrator', 'repo-docs']));
    assert.equal(new Set(canceled.map(event => event.runId)).size, 1);

    await close(entries[2].server);
    const blocked = await send({ operation: 'review', task });
    assert.match(blocked, /^A2A error:/);
    assert.match(blocked, /"state": "blocked"/);
    const finalTrace = await trace();
    assert.equal(finalTrace.filter(event => event.kind === 'review.synthesized').length, 2);
    assert.ok(finalTrace.some(event => event.kind === 'review.blocked' && event.targetWorkerId === 'repo-backend'));
    const blockedRun = finalTrace.find(event => event.kind === 'review.blocked').runId;
    const blockedState = await (await fetch(`${dashboardUrl}/run?id=${blockedRun}`)).json();
    assert.equal(blockedState.steps.find(step => step.stepId === 'synthesis').agentId, 'orchestrator');
    assert.equal(blockedState.steps.find(step => step.stepId === 'synthesis').state, 'blocked');
    await close(entries[0].server);
    process.chdir(entries[0].project_root);
    entries[0].server = await runA2AServer({ agent: 'orchestrator', port: entries[0].port, local: true, emit() {} });
    servers.push(entries[0].server);
    const recovered = await (await fetch(`${dashboardUrl}/task?agent=orchestrator&id=${reviewTaskId}`)).json();
    assert.equal(recovered.source, 'journal');
    assert.match(recovered.artifacts[0].text, /all-checks-matched/);
    assert.match(recovered.artifacts[0].text, /word_count/);
    assert.doesNotMatch(recovered.artifacts[0].text, /GET \/health/);
    assert.doesNotMatch(recovered.artifacts[0].text, /The pinned claim contains two words/);

    const python = process.env.BAHULAM_TEST_CONTROL_PLANE_PYTHON;
    if (!python) return;
    await t.test('real demo Control Plane authorizes the review and loses its state on restart', async managedTest => {
        const reserved = createServer();
        const port = await listen(reserved);
        await close(reserved);
        process.env.BAHULAM_CONTROL_PLANE_URL = `http://127.0.0.1:${port}`;
        const startControlPlane = async () => {
            const child = spawn(python, ['-m', 'uvicorn', 'control_plane.api:app', '--host', '127.0.0.1', '--port', String(port)], {
                stdio: 'ignore',
                windowsHide: true,
                env: { ...process.env, BAHULAM_CONTROL_PLANE_MODE: 'demo',
                    BAHULAM_BACKEND_URL: new URL(process.env.BAHULAM_GATEWAY_URL).origin,
                    BILLING_INTERNAL_TOKEN: 'fixture-internal-token' },
            });
            const exited = once(child, 'exit');
            const stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; };
            managedTest.after(stop);
            for (let attempt = 0; attempt < 40; attempt++) {
                if (child.exitCode !== null) throw new Error(`Control Plane fixture exited with code ${child.exitCode}.`);
                try {
                    const health = await fetch(`${process.env.BAHULAM_CONTROL_PLANE_URL}/health`, { signal: AbortSignal.timeout(650) });
                    if (health.ok) return stop;
                } catch { /* wait for the service to bind */ }
                await delay(150);
            }
            throw new Error('Control Plane fixture did not become reachable.');
        };
        const stop = await startControlPlane();
        await syncWorkbenchRoots({ agents: entries });
        await Promise.all(entries.filter(entry => entry.server.listening).map(entry => close(entry.server)));
        for (const entry of entries) {
            process.chdir(entry.project_root);
            entry.server = await runA2AServer({ agent: entry.agent_slug, port: entry.port, local: true,
                controlPlane: createControlPlaneHttpAdapter(), emit() {} });
            servers.push(entry.server);
        }
        await fs.writeFile(path.join(home, 'factory', 'workstation.json'), JSON.stringify({ control_plane: { enabled: true } }));
        const managedPrompt = prompt.replace('two-repo', 'docs-led two-repo');
        // AC-13: `createManagedDispatch` consumes the server-issued identity and returns
        // it; the dispatchRef used below is the SERVER's, not one minted here.
        const grant = async () => (await createManagedDispatch({
            agentId: 'orchestrator',
            instruction: managedPrompt,
            operation: 'review-prompt',
            runId: randomUUID(),
        })).dispatchRef;
        const { stdout: managedReview } = await runCli(process.execPath, [cliEntry, '--print', managedPrompt], { timeout: 25_000, windowsHide: true });
        assert.match(managedReview, /all-checks-matched/);
        const managedTaskId = managedReview.match(/^A2A task ([\w-]+)/)?.[1];
        const managedEvents = (await trace()).filter(event => event.mode === 'managed');
        const authorized = managedEvents.filter(event => event.kind === 'task.authorized');
        assert.equal(authorized.length, 4);
        assert.equal(new Set(authorized.map(event => event.runId)).size, 1);
        assert.equal(managedEvents.filter(event => event.kind === 'review.evidence').length, 2);
        assert.equal(managedEvents.filter(event => event.kind === 'subagent.authorized').length, 2);
        assert.equal(managedEvents.filter(event => event.kind === 'tool.authorized' && event.plugin === 'hello-world' && event.tool === 'word_count').length, 2);
        const result = JSON.parse(managedReview.slice(managedReview.indexOf('{')));
        const request = managedEvents.find(event => event.kind === 'review.requested');
        assert.equal(request.agentId, 'repo-docs');
        assert.equal(request.targetWorkerId, 'repo-backend');
        assert.equal(result.continuation.state, 'completed');
        assert.ok(managedEvents.some(event => event.kind === 'review.resumed' && event.evidenceTaskId === result.continuation.backendTaskId));
        assert.ok(authorized.some(event => event.taskId === result.continuation.backendTaskId && event.parentTaskId === request.taskId));
        await close(entries[2].server);
        await assert.rejects(runCli(process.execPath, [cliEntry, '--print', managedPrompt], { timeout: 20_000, windowsHide: true }),
            error => {
                const blockedReview = JSON.parse(error.stdout.slice(error.stdout.indexOf('{')));
                return error.code === 1 && blockedReview.checks[0].state === 'completed'
                    && blockedReview.checks[1].state === 'failed' && blockedReview.continuation.state === 'blocked'
                    && blockedReview.synthesis.state === 'blocked';
            });
        const beforeRestart = await getWorkbenchInventory();
        assert.equal(beforeRestart.roots.length, 2);
        const pending = await grant();
        await stop();
        await startControlPlane();
        assert.equal((await getWorkbenchInventory()).roots.length, 0);
        assert.match(await send({ task: managedPrompt, operation: 'review-prompt', dispatchRef: pending }), /authorization|dispatch/i);
        await close(entries[0].server);
        const archivedManaged = await (await fetch(`${dashboardUrl}/task?agent=orchestrator&id=${managedTaskId}`)).json();
        assert.equal(archivedManaged.source, 'journal');
        assert.match(archivedManaged.artifacts[0].text, /all-checks-matched/);
        assert.match(archivedManaged.artifacts[0].text, /word_count/);
        const archivedChecks = JSON.parse(archivedManaged.artifacts[0].text).checks;
        assert.deepEqual(archivedChecks.map(check => check.specialist.pluginCalls[0].metrics.words), [2, 2]);
        assert.equal(JSON.parse(archivedManaged.artifacts[0].text).continuation.a2aTaskId, result.continuation.a2aTaskId);
        assert.ok(archivedChecks.every(check => !Object.hasOwn(check, 'excerpt')));
        const { session, token } = createLocalWorkspaceSession({ targetPath: entries[1].project_root });
        const pluginSession = touchLocalWorkspaceSession(session.id, {
            plugin: { name: 'hello-world' }, workbench_run_id: result.runId,
        });
        const workspace = await startLocalWorkspaceService({ session: pluginSession, token, port: 0 });
        managedTest.after(() => workspace.close());
        const workspaceBase = new URL(workspace.url).origin;
        assert.equal((await fetch(`${workspaceBase}/api/workbench-plugin-run`)).status, 401);
        const headers = { 'X-Bahulam-Local-Token': token };
        const activity = await (await fetch(`${workspaceBase}/api/workbench-plugin-run`, { headers })).json();
        assert.equal(activity.runId, result.runId);
        assert.deepEqual(activity.calls.map(call => call.metrics.words), [2, 2]);
        if (installedPlugin) {
            const views = await (await fetch(`${workspaceBase}/api/plugin-views`, { headers })).json();
            assert.equal(views.views[0].workbenchRun, result.runId);
            assert.equal((await fetch(`${workspaceBase}${views.views[0].url}`, { headers })).status, 200);
        }
    });
});
