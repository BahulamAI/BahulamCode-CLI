import { readWorkstationConfig } from '../factory/workstation-config.mjs';
import { encodeWorkbenchTurn } from './conversation.mjs';
import { readWorkbenchRegistry, RemoteTriggerTool } from '../tools/remote-trigger.mjs';

export function isWorkbenchReviewPrompt(prompt) {
    const text = String(prompt || '').trim();
    if (/^[/@!]/.test(text) || !/\b(?:review|check|verify|compare|inspect)\b/i.test(text)) return false;
    return /\bdocs[- ]led\b/i.test(text) || /\b(?:multi|cross|two)[ -]repo(?:s|sitory|sitories)?\b/i.test(text)
        || /\b(?:both|two|multiple)\s+repo(?:s|sitories)\b/i.test(text)
        || (text.match(/\brepo(?:sitory)?\b/gi)?.length ?? 0) >= 2;
}

export async function runWorkbenchReviewPrompt(prompt, { signal, onUsage, onToolCalls, workerIds, conversation } = {}) {
    const instruction = encodeWorkbenchTurn(prompt, conversation);
    const managed = readWorkstationConfig().control_plane?.enabled === true;
    const row = readWorkbenchRegistry().find(agent => agent.id === 'orchestrator');
    const endpoint = row?.routes?.[managed ? 'managed' : 'local'] || row?.agent_card_url;
    if (!endpoint) throw new Error('Start the Workbench orchestrator before requesting a multi-repo review.');
    let dispatchRef;
    if (managed) {
        const { createManagedDispatch } = await import('../a2a/control-plane-client.mjs');
        dispatchRef = await createManagedDispatch({ agentId: row.id, instruction, operation: 'review-prompt' });
    }
    const output = await RemoteTriggerTool.call({
        endpoint, task: instruction, contextId: conversation?.sessionId, protocol: 'a2a', operation: 'review-prompt', dispatchRef, signal, onUsage, onToolCalls, workerIds,
    });
    const ok = output.startsWith('A2A task ') && output.includes(' (completed):\n');
    if (!ok) return { ok: false, output, answer: output };
    const separator = output.indexOf('\n');
    const review = JSON.parse(output.slice(separator + 1));
    const lines = [`Workbench review ${review.runId}`, `Verdict: ${review.synthesis.verdict}`];
    if (review.continuation?.summary) lines.push(`Docs continuation: ${review.continuation.summary}`);
    for (const check of review.checks) {
        const calls = (check.specialist?.pluginCalls || []).map(call => `${call.plugin}.${call.tool}`).join(', ');
        lines.push(`- ${check.workerId} · ${check.path}:${check.line ?? '—'} · ${check.specialist?.agent || 'Worker'}${calls ? ` · ${calls}` : ''}`);
        lines.push(...(check.specialist?.findings || []).map(finding => finding.replace(/\s+/g, ' ').trim()));
    }
    return { ok, output, answer: lines.join('\n'), runId: review.runId };
}
