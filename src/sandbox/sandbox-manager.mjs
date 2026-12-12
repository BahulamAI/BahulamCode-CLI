import { randomUUID } from 'node:crypto';
import { runWrapperCommand, PersistentWrapperSession, WrapperUnavailableError } from './wrapper-client.mjs';
import { translateWrapperStatus, terminalReasonFor, isTypedStatus } from './typed-status-bridge.mjs';
import { publishRecord, RECORDS, EVENTS } from './bus-bridge.mjs';

/**
 * Session sandbox manager (Q4=B): exactly ONE session sandbox per A2A
 * generated agent, reused across tool calls until agent stop, with a 600s TTL
 * (matching the wrapper session sandbox default). The manager owns the
 * per-agent assignment + E_sandbox / tool-call.started / F_result emissions
 * (GAP-03/04/05) and returns the typed exec evidence record the loop reasons
 * over (wrapper-exec-response/v1). It deliberately does NOT own the recover
 * state machine — detect-install-retry (GAP-07) and the one-shot OOM bump
 * (GAP-08) are cli-loop's; this module only exposes the classification
 * EDGES the loop consumes.
 */

export const SANDBOX_TTL_MS = 600_000;
export const WRAPPER_DEADLINE_MS = 180_000;
export const DEFAULT_SANDBOX_SPEC = Object.freeze({ image: 'python:3.11-slim', cpu: 1, memoryMib: 512 });
export const OOM_BUMP_MEMORY_MIB = 1024;
export const MAX_COMMAND_SUMMARY_CHARS = 120;

const OOM_PATTERN = /killed|out of memory|memoryerror|cannot allocate memory|exit code 137/i;
const DEPENDENCY_PATTERN = /modulenotfounderror|importerror|no module named|cannot find module|command not found|npm error|pip: (command )?not found|no such file or directory: (npm|pip|pnpm|yarn)/i;
const OOM_EXIT_CODES = new Set([137, 134]);

export class SessionSandboxManager {
    /**
     * @param {object} [opts]
     * @param {number} [opts.ttlMs] session lifetime (default 600s, Q4=B)
     * @param {object} [opts.spec] E_sandbox defaults {image, cpu, memoryMib}
     * @param {function} [opts.now]  injectable clock (tests)
     */
    constructor({ ttlMs = SANDBOX_TTL_MS, spec = {}, now = Date.now, persistent = false, spawnFactory = null } = {}) {
        this.ttlMs = ttlMs;
        this.spec = { ...DEFAULT_SANDBOX_SPEC, ...spec };
        this.now = now;
        this.persistent = persistent;
        this.spawnFactory = spawnFactory;
        this._assignments = new Map();
        this._persistent = new Map();
        this._queues = new Map();
        this._closed = false;
        this._destroyed = 0;
    }

    /** One assignment per agent; recomputed on every touch so the TTL is live. */
    acquire(agentId, meta = {}) {
        this._expireStale();
        const id = String(agentId);
        let assignment = this._assignments.get(id);
        if (!assignment) {
            assignment = {
                agentId: id,
                agentSlug: String(meta.agentSlug ?? id),
                sandboxId: meta.sandboxId ?? null,
                activeCallId: null,
                activeCommandSummary: null,
                activeSinceTs: null,
                lastUsedAt: this.now(),
                image: String(meta.image ?? this.spec.image),
                cpu: Number.isFinite(meta.cpu) ? meta.cpu : this.spec.cpu,
                memoryMib: Number.isFinite(meta.memoryMib) ? meta.memoryMib : this.spec.memoryMib,
                createdTs: this.now(),
            };
            this._assignments.set(id, assignment);
        }
        this._publishSandboxState(assignment);
        return assignment;
    }

    /** Execute one command inside the agent's session sandbox. Typed result. */
    exec(opts = {}) {
        const key = String(opts.agentId ?? '');
        const previous = this._queues.get(key) ?? Promise.resolve();
        const result = previous.then(() => this._execOne(opts));
        const tail = result.catch(() => {});
        this._queues.set(key, tail);
        tail.finally(() => { if (this._queues.get(key) === tail) this._queues.delete(key); });
        return result;
    }

    async _execOne({ agentId, agentSlug, composeFile, archive, revision = null, command, signal, attempt = 1, bumpToMemoryMib = null, parentMessageId = null, callId = null, onChunk = null, runId = '', spawnFactory } = {}) {
        if (this._closed) throw new WrapperUnavailableError();
        if (!agentId) throw new Error('Sandbox execution requires a registered agent id.');
        if (bumpToMemoryMib !== null && bumpToMemoryMib !== OOM_BUMP_MEMORY_MIB) {
            throw new Error(`Only the one-shot OOM bump (${OOM_BUMP_MEMORY_MIB} MiB) is supported.`);
        }
        const prior = this._assignments.get(String(agentId));
        if (revision && prior?.revision && prior.revision !== revision) this.stop(agentId);
        const assignment = this.acquire(agentId, { agentSlug });
        if (revision) assignment.revision = revision;
        if (bumpToMemoryMib === OOM_BUMP_MEMORY_MIB) assignment.memoryMib = bumpToMemoryMib;

        const id = callId ?? randomUUID();
        const startedAt = new Date(this.now()).toISOString();
        assignment.activeCallId = id;
        assignment.activeCommandSummary = summarize(command);
        assignment.activeSinceTs = startedAt;
        this._publishSandboxState(assignment);
        await publishRecord(EVENTS.TOOL_CALL_STARTED, {
            ts: startedAt,
            call_id: id,
            parent_message_id: parentMessageId,
            agent_slug: assignment.agentSlug,
            sandbox_id: assignment.sandboxId,
            command: String(command),
            timeout_ms: WRAPPER_DEADLINE_MS,
        });

        try {
            const handleChunk = chunk => {
                publishRecord(EVENTS.TOOL_CALL_OUTPUT_CHUNK, {
                    ts: chunk.ts || new Date().toISOString(),
                    call_id: chunk.tool_call_id || id,
                    stream: chunk.channel,
                    chunk: chunk.payload,
                });
                if (typeof onChunk === 'function') onChunk(chunk);
            };
            const runContext = {
                run_id: runId,
                agent_id: assignment.agentId,
                tool_call_id: id,
                attempt,
            };

            let envelope;
            let chunkLines;
            const persistentResult = this.persistent
                ? await this._execPersistent({ assignment, composeFile, archive, command, runContext, handleChunk, spawnFactory, signal })
                : null;
            if (persistentResult) {
                envelope = persistentResult.envelope;
                chunkLines = persistentResult.chunkLines;
            } else {
                const oneShot = await runWrapperCommand({
                    composeFile, archive, command, signal, spawnFactory, runContext, onChunk: handleChunk,
                });
                envelope = oneShot.envelope;
                chunkLines = oneShot.chunkLines;
            }

            assignment.sandboxId = envelope.sandbox_id;
            assignment.lastUsedAt = this.now();
            const status = await translateWrapperStatus(envelope.status);
            const evidence = {
                attempt,
                bump_to_memory_mib: bumpToMemoryMib,
                duration_ms: envelope.duration_ms,
                exit_code: envelope.exit_code,
                sandbox_id: envelope.sandbox_id,
                status,
                terminal_reason: terminalReasonFor(envelope.status),
                stdout_tail_16k: envelope.stdout,
                stderr_tail_16k: envelope.stderr,
            };
            this._assignments.set(assignment.agentId, assignment);
            const completedAt = new Date().toISOString();
            await publishRecord(RECORDS.F_RESULT, toFResult({
                evidence, assignment, command, callId: id, startedAt, parentMessageId,
                stdoutBytes: Buffer.byteLength(envelope.stdout, 'utf8'),
                stderrBytes: Buffer.byteLength(envelope.stderr, 'utf8'),
                chunkCount: chunkLines.length,
                completedAt,
            }));
            assignment.activeCallId = null;
            assignment.activeCommandSummary = null;
            assignment.activeSinceTs = null;
            this._publishSandboxState(assignment);
            return evidence;
        } catch (error) {
            assignment.lastUsedAt = this.now();
            assignment.activeCallId = null;
            assignment.activeCommandSummary = null;
            assignment.activeSinceTs = null;
            this._publishSandboxState(assignment);
            throw error;
        }
    }

    /** E_sandbox snapshot for `workbench status` / V2. */
    snapshot(agentId) {
        const assignment = this._assignments.get(String(agentId));
        if (!assignment) return null;
        return {
            agent_id: assignment.agentId,
            agent_slug: assignment.agentSlug,
            sandbox_id: assignment.sandboxId,
            active_call_id: assignment.activeCallId,
            active_command_summary: assignment.activeCommandSummary,
            active_since_ts: assignment.activeSinceTs,
            ttl_seconds: Math.round(this.ttlMs / 1000),
            image: assignment.image,
            cpu: assignment.cpu,
            memory_mib: assignment.memoryMib,
        };
    }

    /** Destroy the agent's session sandbox at agent stop (Q4=B). */
    stop(agentId) {
        const id = String(agentId);
        const assignment = this._assignments.get(id);
        if (!assignment) return { agentId: id, destroyed: false };
        this._publishDestroyed(assignment);
        this._assignments.delete(id);
        const pSession = this._persistent.get(id);
        if (pSession) { try { pSession.close(); } catch { /* ignore */ } this._persistent.delete(id); }
        this._destroyed += 1;
        return { agentId: id, destroyed: true };
    }

    /** Destroy every assigned session sandbox (AC-18 teardown counter). */
    stopAll() {
        this._closed = true;
        const total = this._assignments.size;
        for (const assignment of this._assignments.values()) {
            this._publishDestroyed(assignment);
        }
        for (const id of [...this._assignments.keys()]) {
            this._assignments.delete(id);
            this._destroyed += 1;
        }
        for (const session of this._persistent.values()) { try { session.close(); } catch { /* ignore */ } }
        this._persistent.clear();
        return { destroyed: total, assignments: total };
    }

    /**
     * Run one command via the agent's persistent wrapper session; returns
     * `null` (to fall back to the one-shot path) when persistence is
     * unavailable or the session dies mid-call.
     */
    async _execPersistent({ assignment, composeFile, archive, command, runContext, handleChunk, spawnFactory, signal }) {
        const key = assignment.agentId;
        let session = this._persistent.get(key);
        try {
            if (!session) {
                session = new PersistentWrapperSession({ composeFile, archive, spawnFactory: spawnFactory ?? this.spawnFactory });
                await session.start();
                this._persistent.set(key, session);
            }
        } catch {
            this._persistent.delete(key);
            return null;
        }
        try {
            const { envelope, chunkLines } = await session.exec(command, runContext, handleChunk, signal);
            return { envelope, chunkLines };
        } catch (error) {
            try { session.close(); } catch { /* ignore */ }
            this._persistent.delete(key);
            // The command may already have run. Retrying it one-shot can
            // duplicate writes, so surface the uncertain failure to caller.
            throw error;
        }
    }

    get size() { return this._assignments.size; }
    get destroyedCount() { return this._destroyed; }

    _expireStale() {
        const limit = this.now() - this.ttlMs;
        for (const [id, assignment] of this._assignments) {
            if (assignment.lastUsedAt < limit && !assignment.activeCallId) {
                this.stop(id);
            }
        }
    }

    _publishSandboxState(assignment) {
        publishRecord(RECORDS.E_SANDBOX, {
            agent_id: assignment.agentId,
            agent_slug: assignment.agentSlug,
            sandbox_id: assignment.sandboxId,
            active_call_id: assignment.activeCallId,
            active_command_summary: assignment.activeCommandSummary,
            active_since_ts: assignment.activeSinceTs,
            ttl_seconds: Math.round(this.ttlMs / 1000),
            image: assignment.image,
            cpu: assignment.cpu,
            memory_mib: assignment.memoryMib,
            state: assignment.activeCallId ? 'active' : (assignment.sandboxId ? 'idle' : 'provisioned'),
        });
    }

    _publishDestroyed(assignment) {
        publishRecord(RECORDS.E_SANDBOX, {
            agent_id: assignment.agentId,
            agent_slug: assignment.agentSlug,
            sandbox_id: assignment.sandboxId,
            active_call_id: null,
            active_command_summary: null,
            active_since_ts: null,
            ttl_seconds: Math.round(this.ttlMs / 1000),
            image: assignment.image,
            cpu: assignment.cpu,
            memory_mib: assignment.memoryMib,
            state: 'destroyed',
        });
    }
}

/**
 * Classification EDGES for the loop (GAP-07/GAP-08 routing). The state
 * machine — how many install retries, when to bump, when to fail-fast —
 * lives in cli-loop; these helpers only surface the signals.
 */
export function classifyExecFailure(evidence, { stderrHint = '' } = {}) {
    const status = evidence?.status;
    if (!status || isTypedStatus(status) && status === 'pass') return { kind: 'ok', evidence };
    if (status === 'not-run' || status === 'unsupported') return { kind: status, evidence };
    if (isOomSignature(evidence, { stderrHint })) return { kind: 'oom', evidence };
    if (isDependencySignature(evidence, { stderrHint })) return { kind: 'dependency', evidence };
    return { kind: 'other', evidence };
}

export function isOomSignature(evidence, { stderrHint = '' } = {}) {
    if (OOM_EXIT_CODES.has(evidence?.exit_code)) return true;
    return OOM_PATTERN.test(String(evidence?.stderr_tail_16k ?? '')) || OOM_PATTERN.test(String(stderrHint));
}

export function isDependencySignature(evidence, { stderrHint = '' } = {}) {
    return DEPENDENCY_PATTERN.test(String(evidence?.stderr_tail_16k ?? '')) || DEPENDENCY_PATTERN.test(String(stderrHint));
}

function summarize(command) {
    const text = String(command || '').replace(/\s+/g, ' ').trim();
    return text.length > MAX_COMMAND_SUMMARY_CHARS ? `${text.slice(0, MAX_COMMAND_SUMMARY_CHARS)}…` : text;
}

function toFResult({ evidence, assignment, command, callId, startedAt, parentMessageId, stdoutBytes, stderrBytes }) {
    return {
        call_id: callId,
        parent_message_id: parentMessageId,
        agent_slug: assignment.agentSlug,
        sandbox_id: assignment.sandboxId,
        command: String(command),
        started_at: startedAt,
        duration_ms: evidence.duration_ms,
        exit_code: evidence.exit_code,
        status: evidence.status,
        terminal_reason: evidence.terminal_reason ?? null,
        stdout_bytes: stdoutBytes,
        stderr_bytes: stderrBytes,
        stdout_truncated: false,
        stderr_truncated: false,
        stdout_tail_16k: evidence.stdout_tail_16k,
        stderr_tail_16k: evidence.stderr_tail_16k,
        attempt: evidence.attempt,
        bump_to_memory_mib: evidence.bump_to_memory_mib,
    };
}

/** Build a typed cli-side classification without a wrapper round-trip. */
export function cliSideEvidence({ attempt = 1, status, command, sandbox_id = null }) {
    if (!isTypedStatus(status)) throw new Error(`Invalid typed status: ${status}`);
    if (status !== 'not-run' && status !== 'unsupported') {
        throw new Error('cli-side classifications are only not-run / unsupported.');
    }
    return {
        attempt,
        bump_to_memory_mib: null,
        duration_ms: 0,
        exit_code: null,
        sandbox_id,
        status,
        terminal_reason: null,
        stdout_tail_16k: '',
        stderr_tail_16k: '',
        command: String(command ?? ''),
    };
}
