import { createHash, randomUUID } from 'node:crypto';
import { rustTuiAvailable, startRustTuiHost } from '../daemon/rust-tui-host.mjs';

/** Run the Workbench prompt and A2A progress through the shared Rust terminal. */
export function createRustWorkbenchScreen({
    onMessage, repos, workersByHash, workersByName, cwd = process.cwd(),
    stdin = process.stdin, stdout = process.stdout, env = process.env,
    available = rustTuiAvailable, hostFactory = startRustTuiHost,
}) {
    if (!stdin.isTTY || !stdout.isTTY) return null;
    if (!available()) throw new Error('BAHULAM_TUI=rust was requested, but the Rust TUI binary is unavailable. Run npm run tui:build.');

    const sessionId = `workbench_${randomUUID()}`;
    let sequence = 0;
    let turnNumber = 0;
    let closed = false;
    let activeController = null;
    const queue = [];
    let processing = false;
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });

    const host = hostFactory({
        env: { ...env, BAHULAM_TUI: 'rust' },
        mode: 'workbench',
        onCommand: command => {
            const data = command?.data || {};
            if (command?.type === 'prompt') {
                const text = String(data.text || '').trim();
                if (text) {
                    queue.push(text);
                    void drain();
                }
            } else if (command?.type === 'interrupt') {
                activeController?.abort();
            } else if (command?.type === 'bye') {
                close();
            }
        },
        onExit: result => {
            closed = true;
            resolveDone(result);
        },
    });

    const send = (type, data, { agentId = 'main', turnId = null } = {}) => {
        if (closed) return;
        void host.send({
            v: 1,
            seq: ++sequence,
            ts: new Date().toISOString(),
            type,
            session_id: sessionId,
            ...(turnId ? { turn_id: turnId } : {}),
            ...(agentId ? { agent_id: agentId } : {}),
            data,
        });
    };

    send('session_started', { cwd, product: 'workbench' });
    for (const repo of repos) {
        const worker = workersByHash.get(repo.hash) ?? workersByName.get(repo.name);
        if (!worker) continue;
        send('agent_spawned', {
            agent_id: worker.id,
            type: `Repository worker · ${repo.name}`,
            task: `Ready to receive A2A work for ${repo.root}`,
        }, { agentId: worker.id });
        send('agent_status', { agent_id: worker.id, status: 'idle' }, { agentId: worker.id });
    }

    async function drain() {
        if (processing || closed) return;
        processing = true;
        try {
            while (queue.length && !closed) {
                const text = queue.shift();
                const turnId = `workbench_turn_${++turnNumber}`;
                const target = text.match(/^@(\S+)\s+[\s\S]+$/)?.[1];
                const repo = target
                    ? repos.find(item => item.name === target || item.hash === target)
                    : repos[0];
                const worker = repo ? workersByHash.get(repo.hash) ?? workersByName.get(repo.name) : null;
                send('turn_started', { text }, { turnId });
                if (worker) send('agent_status', { agent_id: worker.id, status: 'working' }, { agentId: worker.id, turnId });
                const controller = new AbortController();
                activeController = controller;
                const started = Date.now();
                try {
                    const result = await onMessage(text, message => {
                        send('notice', { level: 'info', title: 'Workbench', cause: String(message).slice(0, 500) }, { agentId: worker?.id ?? 'main', turnId });
                    }, controller.signal);
                    const ok = result !== false && result?.ok !== false;
                    const answer = typeof result === 'object' && result !== null
                        ? String(result.answer ?? '')
                        : (ok ? 'Task completed.' : 'Task was not dispatched.');
                    send('message_end', { text: answer, final_text_hash: createHash('sha256').update(answer).digest('hex') }, { turnId });
                    if (worker) send('agent_finished', { agent_id: worker.id, ok, report: answer }, { agentId: worker.id, turnId });
                    send('turn_ended', { ok, summary: ok ? 'Workbench task completed.' : 'Workbench task failed.', duration_ms: Date.now() - started }, { turnId });
                } catch (error) {
                    const answer = `Workbench error: ${error.message}`;
                    send('message_end', { text: answer, final_text_hash: createHash('sha256').update(answer).digest('hex') }, { turnId });
                    if (worker) send('agent_finished', { agent_id: worker.id, ok: false, error: error.message }, { agentId: worker.id, turnId });
                    send('turn_ended', { ok: false, summary: error.message, duration_ms: Date.now() - started }, { turnId });
                } finally {
                    activeController = null;
                }
            }
        } finally {
            processing = false;
        }
    }

    function close() {
        if (closed) return;
        activeController?.abort();
        host.close();
    }

    return { done, close, dispose: close };
}
