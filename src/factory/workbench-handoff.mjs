const strings = value => Array.isArray(value)
    ? value.filter(item => typeof item === 'string' && item.trim()).slice(0, 12).map(item => item.slice(0, 1200))
    : [];

export function wordCountMetrics(plugin, tool, output) {
    if (plugin !== 'hello-world' || tool !== 'word_count' || !output || typeof output !== 'object') return undefined;
    const counts = {};
    for (const key of ['words', 'characters', 'sentences', 'paragraphs']) {
        if (Number.isSafeInteger(output[key]) && output[key] >= 0) counts[key] = output[key];
    }
    return Object.keys(counts).length ? counts : undefined;
}

/** Normalize a specialist answer without requiring older agents to emit JSON. */
export function createWorkbenchHandoff({ runId, taskId, parentTaskId, agent, status, output, pluginCalls = [], specialists = [], review }) {
    let answer;
    if (typeof output === 'string' && output.trimStart().startsWith('{')) {
        try { answer = JSON.parse(output); } catch { /* ordinary agent text */ }
    }
    const findings = review ? review.checks.filter(item => item.state === 'completed')
        .map(item => `${item.workerId}: ${item.path} ${item.matched ? 'matched' : 'did not match'}`) : strings(answer?.findings);
    const openQuestions = review ? review.checks.filter(item => item.state !== 'completed')
        .map(item => `Evidence unavailable from ${item.workerId} for ${item.path}.`) : strings(answer?.openQuestions);
    const evidence = review ? review.checks.filter(item => item.sha256)
        .map(({ workerId, revision, path, line, sha256, a2aTaskId }) => ({ workerId, revision, path, line, sha256, a2aTaskId }))
        : strings(answer?.evidence);
    const structured = findings.length || openQuestions.length || evidence.length;
    return {
        schema: 'bahulam.workbench.handoff/v1', runId, taskId, parentTaskId: parentTaskId || null, agent, status,
        findings: status === 'completed' && !structured ? strings([output]) : findings,
        evidence,
        openQuestions: status === 'failed' && !structured ? strings([output]) : openQuestions,
        pluginCalls: pluginCalls.slice(0, 40),
        specialists: specialists.slice(0, 10),
        ...(review ? { synthesis: review.synthesis } : {}),
    };
}

/** Review history stores verified references and state, omitting prompts and file contents. */
export function reviewJournalResult(review) {
    const continuation = review.continuation;
    return {
        checks: review.checks.map(({ contains, excerpt, reason, specialist, ...check }) => specialist ? {
            ...check,
            specialist: {
                agent: specialist.agent, runId: specialist.runId, taskId: specialist.taskId,
                subagentRunId: specialist.subagentRunId, status: specialist.status,
                pluginCalls: specialist.pluginCalls.map(({ plugin, tool, callId, success, metrics }) => ({
                    plugin, tool, callId, success, metrics: success ? wordCountMetrics(plugin, tool, metrics) : undefined,
                })),
            },
        } : check),
        synthesis: review.synthesis,
        ...(continuation ? { continuation: {
            state: continuation.state, workerId: continuation.workerId, a2aTaskId: continuation.a2aTaskId,
            docsTaskId: continuation.docsTaskId, backendTaskId: continuation.backendTaskId,
        } } : {}),
    };
}
