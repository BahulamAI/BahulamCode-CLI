const TERMINAL = new Set(['completed', 'failed', 'canceled', 'unconfirmed']);
const number = value => Number.isFinite(value) && value >= 0 ? value : 0;

/** Cumulative, exclusive usage: a task never includes its descendants' usage. */
export function createTaskTelemetry({ agentId, taskId, parentTaskId, runId, publish, now = Date.now }) {
    let revision = 0;
    let startedAt;
    let terminal = false;
    return (state, usage) => {
        if (terminal) return;
        const time = now();
        startedAt ??= time;
        terminal = TERMINAL.has(state);
        const snapshot = { agentId, taskId, parentTaskId, runId: runId(), revision: ++revision,
            state, startedAt, updatedAt: time, ...(terminal ? { finishedAt: time } : {}),
            usage: { input_tokens: number(usage?.input_tokens), output_tokens: number(usage?.output_tokens),
                ...(Number.isFinite(usage?.cost_usd) ? { cost_usd: number(usage.cost_usd) } : {}),
                ...(usage?.model ? { model: usage.model } : {}) } };
        publish(snapshot);
        return snapshot;
    };
}

export function sumTaskUsage(items) {
    const result = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
    for (const usage of items) {
        result.input_tokens += number(usage?.input_tokens);
        result.output_tokens += number(usage?.output_tokens);
        if (Number.isFinite(usage?.cost_usd)) result.cost_usd = (result.cost_usd || 0) + number(usage.cost_usd);
        if (usage?.model) result.model = usage.model;
    }
    result.total_tokens = result.input_tokens + result.output_tokens;
    return result;
}

/** Deduplicate SSE/journal snapshots and restrict accounting to one root task tree. */
export class TaskTelemetryLedger {
    constructor() { this.tasks = new Map(); this.rootTaskId = null; }
    accept(event) {
        if (!this.rootTaskId || !event?.taskId || !event.agentId || !Number.isSafeInteger(event.revision)
            || event.revision < 1 || !['working', ...TERMINAL].includes(event.state)
            || !Number.isFinite(event.startedAt) || !Number.isFinite(event.updatedAt)) return false;
        const root = this.tasks.get(this.rootTaskId);
        if (event.taskId !== this.rootTaskId && !this.tasks.has(event.parentTaskId)
            && !(root?.runId && event.runId === root.runId)) return false;
        const previous = this.tasks.get(event.taskId);
        if (previous && (previous.agentId !== event.agentId || previous.revision >= event.revision
            || TERMINAL.has(previous.state))) return false;
        this.tasks.set(event.taskId, { ...event });
        return true;
    }
    hasAgent(id) { return [...this.tasks.values()].some(task => task.agentId === id); }
    usage() { return sumTaskUsage([...this.tasks.values()].map(task => task.usage)); }
    agents(now = Date.now()) {
        const grouped = new Map();
        for (const task of this.tasks.values()) {
            if (!grouped.has(task.agentId)) grouped.set(task.agentId, []);
            grouped.get(task.agentId).push(task);
        }
        return [...grouped].map(([agentId, tasks]) => {
            // Union busy intervals: concurrent tasks on one worker must not double its wall time.
            const spans = tasks.map(t => [t.startedAt, t.finishedAt ?? Math.max(t.updatedAt, now)])
                .sort((a, b) => a[0] - b[0]);
            let elapsed = 0, end = -Infinity;
            for (const [start, finish] of spans) {
                elapsed += Math.max(0, finish - Math.max(start, end));
                end = Math.max(end, finish);
            }
            const latest = tasks.reduce((a, b) => a.updatedAt > b.updatedAt ? a : b);
            const working = tasks.some(t => !TERMINAL.has(t.state));
            return { agentId, elapsed_ms: elapsed, status: working ? 'working'
                : latest.state === 'completed' ? 'online' : latest.state === 'canceled' ? 'cancelled' : latest.state,
                ...sumTaskUsage(tasks.map(t => t.usage)) };
        });
    }
    close(state = 'unconfirmed', now = Date.now()) {
        for (const task of this.tasks.values()) {
            if (!TERMINAL.has(task.state)) Object.assign(task, { state, finishedAt: now, updatedAt: now });
        }
    }
}
