/** Public A2A text only. Keep worker messages separate from the primary transcript. */
export class WorkbenchLiveMessages {
    constructor({ emit, turnId }) {
        this.emit = emit;
        this.turnId = turnId;
        this.messages = [];
        this.byId = new Map();
        this.open = new Map();
        this.phases = new Map();
        this.seen = new Set();
    }

    publish(type, message, text) {
        this.emit(type, { text, message_id: message.id, source_task_id: message.taskId,
            source_agent_id: message.agentId }, {
            agentId: message.agentId === 'orchestrator' ? 'main' : message.agentId,
            parentAgentId: message.agentId === 'orchestrator' ? null : 'orchestrator',
        });
    }

    accept(type, data) {
        if (data.event_id && this.seen.has(data.event_id)) return;
        if (data.event_id) this.seen.add(data.event_id);
        const text = String(data.text ?? data.content ?? data.message ?? '');
        if (!text) return;
        // An untagged root event must never inherit the selected @worker's identity.
        const agentId = data.worker_id || 'orchestrator';
        const stream = `${agentId}:${data.source_task_id || ''}`;
        const id = data.message_id || this.open.get(stream)?.id || `${this.turnId}:message:${this.messages.length}`;
        const key = `${stream}:${id}`;
        let message = this.byId.get(key);
        if (message?.done) return;
        if (!message) {
            message = { id, agentId, stream, taskId: data.source_task_id, text: '', done: false };
            this.messages.push(message);
            this.byId.set(key, message);
            const phase = this.phases.get(agentId) || [];
            phase.push(message);
            this.phases.set(agentId, phase);
        }
        if (type === 'content_partial') {
            message.text += text;
            this.open.set(stream, message);
            this.publish(type, message, text);
        } else {
            // A content event completes the same message; it is not another delta.
            message.text = text;
            message.done = true;
            this.open.delete(stream);
            this.publish(type, message, text);
        }
    }

    close(agentId) {
        for (const [stream, message] of this.open) {
            if (agentId && message.agentId !== agentId) continue;
            message.done = true;
            this.publish('content', message, message.text);
            this.open.delete(stream);
        }
    }

    toolStarted(agentId) {
        this.close(agentId);
        this.phases.set(agentId, []);
    }

    matches(answer, agentId) {
        const all = this.messages.filter(message => message.agentId === agentId);
        const phase = this.phases.get(agentId) || [];
        return [all.at(-1)?.text, phase.map(m => m.text).join('\n'), all.map(m => m.text).join('\n\n')]
            .some(text => text?.trim() === answer.trim());
    }

    finish(answer, selectedWorkerId) {
        const workerReply = answer && !this.matches(answer, 'orchestrator')
            && selectedWorkerId && this.matches(answer, selectedWorkerId);
        if (workerReply) {
            this.workerReply = { agentId: selectedWorkerId, text: answer };
        } else if (answer && !this.matches(answer, 'orchestrator')) {
            const pending = [...this.open.values()].find(m => m.agentId === 'orchestrator' && answer.startsWith(m.text));
            this.accept('content', pending ? { text: answer, message_id: pending.id,
                source_task_id: pending.taskId } : { text: answer });
        }
        this.close();
    }

    primaryText() {
        const texts = this.messages.filter(m => m.agentId === 'orchestrator').map(m => m.text);
        // Preserve an explicit @worker's answer in conversation context without displaying it twice.
        if (this.workerReply) texts.push(`Worker ${this.workerReply.agentId}:\n${this.workerReply.text}`);
        return texts.join('\n\n');
    }
}
