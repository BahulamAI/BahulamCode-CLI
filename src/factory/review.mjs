import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import path from 'node:path';

const git = promisify(execFile);
const maxFileBytes = 256 * 1024;

export function parseReviewEvidence(value) {
    if (!value || typeof value.revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.revision)
        || typeof value.path !== 'string' || value.path.length > 240
        || value.path.split('/').some(part => !part || part === '.' || part === '..')
        || /[\\:\x00-\x1f]/.test(value.path)
        || typeof value.contains !== 'string' || !value.contains.trim()
        || value.contains.length > 240 || /[\r\n]/.test(value.contains)) {
        throw new Error('Review evidence requires a full commit ID, repository-relative path, and single-line contains value.');
    }
    return { revision: value.revision, path: value.path, contains: value.contains };
}

export function parseReviewSpecialist(value) {
    if (value === undefined) return undefined;
    const { agent, pluginTools, instruction } = value || {};
    if (typeof agent !== 'string' || !/^[a-zA-Z0-9_.:/-]{1,160}$/.test(agent)
        || !Array.isArray(pluginTools) || pluginTools.length < 1 || pluginTools.length > 4
        || pluginTools.some(name => typeof name !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(name))
        || typeof instruction !== 'string' || !instruction.trim() || instruction.length > 1600) {
        throw new Error('A review specialist requires an agent slug, one to four plugin tools, and an instruction.');
    }
    return { agent, pluginTools: [...new Set(pluginTools)], instruction };
}

export function parseReviewPlan(text) {
    const plan = JSON.parse(text);
    if (!Array.isArray(plan?.checks) || plan.checks.length < 2 || plan.checks.length > 8) {
        throw new Error('A review plan requires two to eight checks.');
    }
    const checks = plan.checks.map(check => {
        const { workerId, repository, capability } = check || {};
        if ((workerId === undefined) === (repository === undefined)
            || (workerId !== undefined && (typeof workerId !== 'string' || !/^repo-[a-z0-9_-]{1,100}$/.test(workerId)))
            || (repository !== undefined && (typeof repository !== 'string' || !repository.trim() || repository.length > 512))
            || (capability !== undefined && (typeof capability !== 'string' || !/^[a-z0-9_.:-]{1,100}$/.test(capability)))) {
            throw new Error('Each review check needs one workerId or repository selector, with an optional capability.');
        }
        return { workerId, repository, capability, ...parseReviewEvidence(check), specialist: parseReviewSpecialist(check.specialist) };
    });
    if (plan.workflow !== undefined && plan.workflow !== 'docs-led') throw new Error('Unknown review workflow.');
    if (plan.workflow === 'docs-led' && checks.length !== 2) throw new Error('A docs-led review requires a docs check followed by one backend check.');
    return { checks, ...(plan.workflow ? { workflow: plan.workflow } : {}) };
}

export async function planPromptReview(instruction, registry, specialist, complete, signal, workflow) {
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 8000) {
        throw new Error('A review prompt must contain between 1 and 8,000 characters.');
    }
    const roots = registry.filter(row => row.kind === 'repository' && row.project_root && row.agent_card_url);
    if (roots.length < 2) throw new Error('Register at least two repository workers before asking for a multi-repo review.');
    const candidates = roots.map(row => ({ workerId: row.id, repository: path.basename(row.project_root) }));
    const system = [
        'Plan a read-only Workbench review. Return only a JSON object with a checks array.',
        'Each check has workerId, path (relative to the repository), and contains (exact literal text to verify).',
        'Use at least two distinct listed workers and only checks requested by the user. Never guess a file path or literal.',
        ...(workflow === 'docs-led' ? ['Return exactly two checks in order: documentation first, backend evidence second.'] : []),
        'If the requested repositories, relative paths, or literal claims cannot be determined, return {"needsDetails":true}.',
        'This response is a plan, not evidence. Do not call tools, select plugins, choose revisions, or include an explanation.',
    ].join(' ');
    const text = await complete(system, JSON.stringify({ candidates, request: instruction }));
    if (typeof text !== 'string' || text.length > 24000) throw new Error('The planner returned an invalid review plan.');
    let plan;
    try { plan = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
    catch { throw new Error('The planner returned invalid JSON for the review.'); }
    if (plan?.needsDetails === true || !Array.isArray(plan?.checks)) {
        throw new Error('Name at least two registered repos and give the file path and exact text to verify in each.');
    }
    if (plan.checks.length < 2 || plan.checks.length > 8 || new Set(plan.checks.map(check => check?.workerId)).size < 2) {
        throw new Error('The review planner must choose two to eight checks across at least two registered workers.');
    }
    const checks = await Promise.all(plan.checks.map(async check => {
        const worker = roots.find(root => root.id === check?.workerId);
        if (!worker) throw new Error('The review planner selected a worker outside the Workbench registry.');
        const { stdout } = await git('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
            cwd: worker.project_root, windowsHide: true, timeout: 5000, maxBuffer: 2048, signal,
        });
        return { workerId: worker.id, capability: 'repository.inspect',
            ...parseReviewEvidence({ revision: stdout.trim(), path: check.path, contains: check.contains }), specialist };
    }));
    return parseReviewPlan(JSON.stringify({ checks, workflow }));
}

function selectWorkers(checks, registry) {
    const rows = registry.filter(row => row.kind === 'repository');
    const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
    return checks.map(({ workerId, repository, capability, ...request }, index) => {
        const candidates = workerId ? rows.filter(row => row.id === workerId) : rows.filter(row => {
            if (!row.project_root) return false;
            const root = path.normalize(row.project_root);
            const selector = path.isAbsolute(repository) ? path.normalize(repository) : repository;
            return key(path.isAbsolute(repository) ? root : path.basename(root)) === key(selector);
        });
        if (candidates.length !== 1) {
            throw new Error(`Expected one registered repository worker for '${workerId || repository}', found ${candidates.length}.`);
        }
        return { workerId: candidates[0].id, capability: capability || (repository ? 'repository.inspect' : undefined),
            stepId: `evidence-${index + 1}`, ...request };
    });
}

export async function requireWorkerCapability(endpoint, capability, signal) {
    const cardUrl = new URL(endpoint);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(cardUrl.hostname)
        || !['http:', 'https:'].includes(cardUrl.protocol) || cardUrl.username || cardUrl.password
        || cardUrl.pathname !== '/.well-known/agent-card.json' || cardUrl.search || cardUrl.hash) {
        throw new Error('Review capability checks require a local Workbench Agent Card.');
    }
    const response = await fetch(cardUrl, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]) });
    if (!response.ok) throw new Error('The worker Agent Card could not be read.');
    const card = await response.json();
    if (!Array.isArray(card.skills) || !card.skills.some(skill => skill.id === capability)) {
        throw new Error(`The worker does not advertise '${capability}'.`);
    }
}

export async function collectReviewEvidence(text, cwd, signal) {
    const input = JSON.parse(text);
    const request = parseReviewEvidence(input);
    const opts = { cwd, windowsHide: true, timeout: 5_000, maxBuffer: maxFileBytes, signal };
    const { stdout: prefix } = await git('git', ['rev-parse', '--show-prefix'], opts);
    if (prefix.trim()) throw new Error('Pinned evidence requires a worker rooted at the Git checkout top level.');
    const { stdout: revision } = await git('git', ['rev-parse', '--verify', `${request.revision}^{commit}`], opts);
    if (revision.trim() !== request.revision) throw new Error('The requested object is not a commit.');
    const { stdout: bytes } = await git('git', ['cat-file', 'blob', `${request.revision}:${request.path}`], { ...opts, encoding: 'buffer' });
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r?\n/);
    const line = lines.findIndex(value => value.includes(request.contains));
    const offset = line < 0 ? -1 : lines[line].indexOf(request.contains);
    const excerpt = line < 0 ? null : lines[line].slice(Math.max(0, offset - 160), offset + request.contains.length + 160);
    return {
        ...request,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        line: line < 0 ? null : line + 1,
        matched: line >= 0,
        ...(input.includeExcerpt === true ? { excerpt } : {}),
    };
}

function completedReviewArtifact(reply) {
    if (!reply?.ok || !reply.receipt?.childTaskId || reply.receipt.state !== 'TASK_STATE_COMPLETED') {
        throw new Error('The worker did not complete the evidence task.');
    }
    return JSON.parse(reply.output.replace(/^A2A task [^\n]+:\n/, ''));
}

export function reviewEvidenceReference(check) {
    return { taskId: check.a2aTaskId, workerId: check.workerId, revision: check.revision, path: check.path,
        sha256: check.sha256, line: check.line, matched: check.matched, claim: check.contains, excerpt: check.excerpt };
}

function validReviewExcerpt(ref, claim) {
    return ref.matched
        ? typeof ref.excerpt === 'string' && ref.excerpt.length <= 560 && ref.excerpt.includes(claim)
        : ref.excerpt === null;
}

export function parseReviewContinuation(text) {
    const data = JSON.parse(text);
    for (const ref of [data?.docs, data?.backend]) {
        if (!ref || !/^[a-zA-Z0-9_-]{1,160}$/.test(ref.taskId || '')
            || !/^repo-[a-z0-9_-]{1,100}$/.test(ref.workerId || '')
            || !/^[a-f0-9]{64}$/.test(ref.sha256 || '') || typeof ref.matched !== 'boolean'
            || (ref.matched ? !(Number.isSafeInteger(ref.line) && ref.line > 0) : ref.line !== null)) {
            throw new Error('A review continuation requires two pinned evidence references.');
        }
        parseReviewEvidence({ ...ref, contains: ref.claim });
        if (!validReviewExcerpt(ref, ref.claim)) throw new Error('The continuation includes an invalid evidence excerpt.');
    }
    if (data.docs.workerId === data.backend.workerId || data.docs.taskId === data.backend.taskId) {
        throw new Error('Review continuation requires distinct repository evidence tasks.');
    }
    return { docs: data.docs, backend: data.backend };
}

export async function runEvidenceReview({ checks, workflow }, forward, trace, registry, signal, runId) {
    const assignments = selectWorkers(checks, registry);
    if (new Set(assignments.map(check => check.workerId)).size < 2) {
        throw new Error('A review plan needs at least two distinct repository workers.');
    }
    const docsLed = workflow === 'docs-led';
    const dependsOn = docsLed ? ['docs-resume'] : assignments.map(check => check.stepId);
    trace('review.step', { stepId: 'synthesis', state: 'queued', dependsOn });
    for (const [i, { stepId, workerId }] of assignments.entries()) {
        trace('review.step', { stepId, targetWorkerId: workerId, state: 'queued',
            ...(docsLed && i === 1 ? { dependsOn: ['evidence-1'] } : {}) });
    }
    const evaluate = async ({ workerId, stepId, capability, specialist, ...request }, { requestWorkerId, parentTaskId } = {}) => {
        const fields = { stepId, targetWorkerId: workerId };
        trace('review.step', { ...fields, state: 'running' });
        try {
            const reply = await forward(workerId, JSON.stringify({ ...request, specialist, requestWorkerId,
                ...(docsLed ? { includeExcerpt: true } : {}) }), 'review-evidence', capability, parentTaskId);
            const { receipt, childHandoff } = reply;
            if (!reply.ok || !receipt?.childTaskId || receipt.state !== 'TASK_STATE_COMPLETED') {
                const reason = specialist && childHandoff?.openQuestions?.[0];
                throw new Error(typeof reason === 'string' ? reason.slice(0, 240) : 'The worker did not complete the evidence task.');
            }
            const evidence = completedReviewArtifact(reply);
            if (evidence.revision !== request.revision || evidence.path !== request.path || evidence.contains !== request.contains
                || !/^[a-f0-9]{64}$/.test(evidence.sha256) || typeof evidence.matched !== 'boolean'
                || (evidence.matched ? !(Number.isSafeInteger(evidence.line) && evidence.line > 0) : evidence.line !== null)) {
                throw new Error('The worker returned invalid evidence.');
            }
            if (docsLed && !validReviewExcerpt(evidence, request.contains)) throw new Error('The worker returned an invalid evidence excerpt.');
            if (requestWorkerId && evidence.evidenceRequest?.workerId !== requestWorkerId) {
                throw new Error('The docs worker did not request the planned backend evidence.');
            }
            let observed;
            if (specialist) {
                const run = childHandoff?.specialists?.find(item => item.status === 'completed' && item.runId === runId
                    && item.taskId === receipt.childTaskId && typeof item.subagentRunId === 'string'
                    && Array.isArray(item.pluginCalls)
                    && specialist.pluginTools.every(tool => item.pluginCalls.some(call => call.tool === tool && call.success && call.plugin)));
                if (!run) throw new Error('The specialist did not return successful calls for every required plugin tool.');
                observed = run;
            }
            trace('review.evidence', { ...fields, childTaskId: receipt.childTaskId, state: 'completed',
                revision: evidence.revision, evidencePath: evidence.path, evidenceHash: evidence.sha256, evidenceMatched: evidence.matched });
            return { stepId, workerId, ...request, state: 'completed', a2aTaskId: receipt.childTaskId,
                sha256: evidence.sha256, line: evidence.line, matched: evidence.matched,
                ...(docsLed ? { excerpt: evidence.excerpt } : {}), ...(observed ? { specialist: observed } : {}) };
        } catch (error) {
            const state = signal.aborted ? 'canceled' : 'failed';
            trace('review.step', { ...fields, state });
            return { stepId, workerId, ...request, state, reason: error.message };
        }
    };
    let outcomes;
    let continuation;
    if (docsLed) {
        const [docs, backend] = assignments;
        trace('review.step', { stepId: 'docs-resume', targetWorkerId: docs.workerId, state: 'queued', dependsOn: ['evidence-1', 'evidence-2'] });
        const first = await evaluate(docs, { requestWorkerId: backend.workerId });
        signal.throwIfAborted();
        let second = { stepId: backend.stepId, workerId: backend.workerId, state: 'blocked', reason: 'The docs worker could not request evidence.' };
        if (first.state === 'completed') {
            trace('review.step', { stepId: 'docs-resume', targetWorkerId: docs.workerId, state: 'waiting', dependsOn: ['evidence-2'] });
            second = await evaluate(backend, { parentTaskId: first.a2aTaskId });
        } else {
            trace('review.step', { stepId: backend.stepId, targetWorkerId: backend.workerId, state: 'blocked', dependsOn: ['evidence-1'] });
        }
        outcomes = [first, second];
        if (first.state === 'completed' && second.state === 'completed') {
            signal.throwIfAborted();
            const resume = { docs: reviewEvidenceReference(first), backend: reviewEvidenceReference(second) };
            trace('review.step', { stepId: 'docs-resume', targetWorkerId: docs.workerId, state: 'running', dependsOn: ['evidence-2'] });
            try {
                const reply = await forward(docs.workerId, JSON.stringify(resume), 'review-resume', docs.capability, first.a2aTaskId);
                const artifact = completedReviewArtifact(reply);
                if (artifact.docsTaskId !== first.a2aTaskId || artifact.backendTaskId !== second.a2aTaskId
                    || typeof artifact.summary !== 'string' || !artifact.summary.trim()) {
                    throw new Error('The docs worker returned an invalid continuation.');
                }
                continuation = { state: 'completed', workerId: docs.workerId, a2aTaskId: reply.receipt.childTaskId,
                    docsTaskId: artifact.docsTaskId, backendTaskId: artifact.backendTaskId, summary: artifact.summary };
                trace('review.resumed', { stepId: 'docs-resume', targetWorkerId: docs.workerId, state: 'completed',
                    dependsOn: ['evidence-2'], childTaskId: continuation.a2aTaskId, evidenceTaskId: second.a2aTaskId });
            } catch (error) {
                continuation = { state: 'failed', workerId: docs.workerId, reason: error.message };
                trace('review.step', { stepId: 'docs-resume', targetWorkerId: docs.workerId, state: 'failed', dependsOn: ['evidence-2'] });
            }
        } else {
            continuation = { state: 'blocked', workerId: docs.workerId };
            trace('review.step', { stepId: 'docs-resume', targetWorkerId: docs.workerId, state: 'blocked', dependsOn: ['evidence-1', 'evidence-2'] });
        }
    } else {
        outcomes = await Promise.all(assignments.map(check => evaluate(check)));
    }
    if (signal.aborted) {
        trace('review.step', { stepId: 'synthesis', state: 'canceled', dependsOn });
        signal.throwIfAborted();
    }
    const blocked = outcomes.filter(check => check.state !== 'completed');
    if (continuation?.state === 'failed') blocked.push(continuation);
    if (blocked.length) {
        for (const check of blocked) trace('review.blocked', { stepId: 'synthesis', state: 'blocked', dependsOn,
            targetWorkerId: check.workerId, revision: check.revision, evidencePath: check.path });
        return { checks: outcomes, continuation, synthesis: { state: 'blocked', dependsOn, blockedBy: [...new Set(blocked.map(check => check.workerId))] } };
    }
    const missing = outcomes.filter(check => !check.matched).length;
    trace('review.step', { stepId: 'synthesis', state: 'running', dependsOn });
    trace('review.synthesized', { stepId: 'synthesis', state: 'completed', dependsOn, evidenceCount: outcomes.length, missingCount: missing });
    return { checks: outcomes, continuation, synthesis: { state: 'completed', dependsOn, verdict: missing ? 'discrepancies-found' : 'all-checks-matched', missing } };
}
