import { randomUUID } from 'node:crypto';
import { readWorkstationConfig } from '../factory/workstation-config.mjs';
import { readWorkbenchRegistry, RemoteTriggerTool } from '../tools/remote-trigger.mjs';

export function isWorkbenchReviewPrompt(prompt) {
    const text = String(prompt || '').trim();
    if (/^[/@!]/.test(text) || !/\b(?:review|check|verify|compare|inspect)\b/i.test(text)) return false;
    return /\bdocs[- ]led\b/i.test(text) || /\b(?:multi|cross|two)[ -]repo(?:s|sitory|sitories)?\b/i.test(text)
        || /\b(?:both|two|multiple)\s+repo(?:s|sitories)\b/i.test(text)
        || (text.match(/\brepo(?:sitory)?\b/gi)?.length ?? 0) >= 2;
}

export async function runWorkbenchReviewPrompt(prompt, { signal, onUsage, onToolCalls, runId } = {}) {
    const managed = readWorkstationConfig().control_plane?.enabled === true;
    const row = readWorkbenchRegistry().find(agent => agent.id === 'orchestrator');
    const endpoint = row?.routes?.[managed ? 'managed' : 'local'] || row?.agent_card_url;
    if (!endpoint) throw new Error('Start the Workbench orchestrator before requesting a multi-repo review.');
    let dispatchRef;
    // AC-13: in MANAGED mode the Control Plane issues the run (and the task/attempt/
    // dispatch below it). Only the OFFLINE path names a run locally, explicitly, because
    // there is no server to ask.
    let reviewRunId = runId;
    if (managed) {
        const { createManagedDispatch, getWorkbenchInventory } =
            await import('../a2a/control-plane-client.mjs');
        const inventory = await getWorkbenchInventory();
        const identity = await createManagedDispatch({
            agentId: row.id,
            instruction: prompt,
            operation: 'review-prompt',
            workbenchId: inventory?.workbench_id,
        });
        dispatchRef = identity.dispatchRef;
        reviewRunId = identity.runId;
    } else if (typeof reviewRunId !== 'string' || !reviewRunId) {
        // Offline: the local store owns the identity. Explicit, not a silent default.
        reviewRunId = randomUUID();
    }
    const output = await RemoteTriggerTool.call({
        endpoint, task: prompt, protocol: 'a2a', operation: 'review-prompt', dispatchRef, signal, onUsage, onToolCalls,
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
    // AC-13: report the run this turn actually used — the Control-Plane-issued one in
    // managed mode. `review.runId` is the orchestrator's own internal id and is not the
    // ledger run, so it must not be reported as one.
    return { ok, output, answer: lines.join('\n'), runId: reviewRunId };
}
