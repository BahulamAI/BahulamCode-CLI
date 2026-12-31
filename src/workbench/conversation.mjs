export const WORKBENCH_TURN_SCHEMA = 'bahulam.workbench.turn/v1';

// This envelope travels in the task body, so managed dispatch authorization binds
// the session and bootstrap context as well as the current instruction.
export function encodeWorkbenchTurn(instruction, conversation) {
    if (!conversation?.sessionId) return instruction;
    return JSON.stringify({ schema: WORKBENCH_TURN_SCHEMA, instruction, conversation });
}

export function decodeWorkbenchTurn(text) {
    let value;
    try { value = JSON.parse(text); } catch { return { instruction: text }; }
    if (value?.schema !== WORKBENCH_TURN_SCHEMA) return { instruction: text };
    const c = value.conversation;
    if (typeof value.instruction !== 'string' || !c || typeof c.sessionId !== 'string'
        || !c.sessionId.length || c.sessionId.length > 500
        || (c.history !== undefined && !Array.isArray(c.history))
        || (c.ancestors !== undefined && (!Array.isArray(c.ancestors) || c.ancestors.some(id => typeof id !== 'string')))) {
        throw new Error('Invalid Workbench conversation context.');
    }
    // Caller-provided bootstrap context cannot supply system instructions or fabricated tool executions.
    const history = (c.history || []).map(message => {
        if (!['user', 'assistant'].includes(message?.role) || typeof message.content !== 'string') {
            throw new Error('Workbench bootstrap history must contain user/assistant text messages.');
        }
        return { role: message.role, content: message.content };
    });
    return { instruction: value.instruction, conversation: { sessionId: c.sessionId, history,
        reset: c.reset === true, ancestors: c.ancestors || [] } };
}

export function conversationHistory(history = [], { excludeInterventionId } = {}) {
    return history.filter(message => ['user', 'assistant'].includes(message?.role)
        && (!excludeInterventionId || message.interventionId !== excludeInterventionId))
        .map(message => ({ role: message.role, content: typeof message.content === 'string' ? message.content
            : Array.isArray(message.content) ? message.content.filter(block => block.type === 'text').map(block => block.text).join('\n') : '' }))
        .filter(message => message.content);
}
