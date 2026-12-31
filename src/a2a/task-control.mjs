export const A2A_TASK_TIMEOUT_MS = 300_000;

/** One execution's authenticated input mailbox and owned child-task tree. */
export class TaskControl {
    constructor({ signal, emit, steerChild, orchestrator = false }) {
        Object.assign(this, { signal, emit, steerChild, orchestrator });
        this.mailbox = [];
        this.receipts = new Map();
        this.deliveredIds = new Set();
        this.children = new Map();
        this.accepting = true;
        this.cancelListener = () => { void this.cancelChildren(); };
        signal.addEventListener('abort', this.cancelListener, { once: true });
    }
    take() { return this.mailbox.splice(0); }
    hasPending() { return this.mailbox.length > 0; }
    delivered(id, workerId) {
        if (!this.receipts.has(id) || this.deliveredIds.has(id)) return;
        this.deliveredIds.add(id);
        this.emit('user_intervention_delivered', { intervention_id: id, worker_id: workerId });
    }
    addChild(child) {
        this.children.set(child.taskId, child);
        if (this.signal.aborted) void Promise.resolve().then(() => child.cancel()).catch(() => {});
        return () => this.children.delete(child.taskId);
    }
    async submit({ instruction, interventionId, workerId = null }) {
        const previous = this.receipts.get(interventionId);
        if (previous) {
            if (previous.instruction !== instruction || previous.workerId !== workerId) {
                throw new Error('Follow-up ID already belongs to another instruction.');
            }
            const result = await previous.promise;
            return { ...result, status: this.deliveredIds.has(interventionId) ? 'delivered'
                : result.status === 'accepted' ? 'duplicate' : result.status };
        }
        if (!this.accepting || this.signal.aborted) return { status: 'queued_next_turn', interventionId };
        if (workerId && !this.orchestrator) throw new Error('Only the orchestrator can target another worker.');
        if (this.receipts.size >= 256) throw new Error('Task follow-up limit reached.');
        // Store before routing: a child can acknowledge delivery immediately.
        const promise = Promise.resolve().then(() => this.route({ instruction, interventionId, workerId }));
        this.receipts.set(interventionId, { instruction, workerId, promise });
        return promise;
    }
    async route({ instruction, interventionId, workerId }) {
        if (!this.accepting || this.signal.aborted) return { status: 'queued_next_turn', interventionId };
        const children = [...this.children.values()].filter(child => !workerId || child.workerId === workerId);
        // An inactive @worker becomes a separately tracked next turn in the CLI.
        if (workerId && !children.length) return { status: 'queued_next_turn', interventionId };
        if (!workerId) this.mailbox.push({ instruction, interventionId });
        const results = await Promise.allSettled(children.map(child => this.steerChild(child, { instruction, interventionId })));
        for (const result of results) if (result.status === 'fulfilled' && result.value.status === 'delivered') {
            this.delivered(interventionId, workerId);
        }
        const accepted = !workerId || results.some(result => result.status === 'fulfilled'
            && ['accepted', 'duplicate', 'delivered'].includes(result.value.status));
        if (!accepted) return { status: 'queued_next_turn', interventionId };
        this.emit('user_intervention_accepted', { intervention_id: interventionId, worker_id: workerId });
        return { status: 'accepted', interventionId };
    }
    async cancelChildren() {
        await Promise.allSettled([...this.children.values()].map(child => Promise.resolve().then(() => child.cancel())));
    }
    close() {
        this.accepting = false;
        this.signal.removeEventListener('abort', this.cancelListener);
    }
}
