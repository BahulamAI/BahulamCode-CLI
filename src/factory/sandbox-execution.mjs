import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { SessionSandboxManager } from '../sandbox/sandbox-manager.mjs';

const run = promisify(execFile);
const maxArchiveBytes = 32 * 1024 * 1024;

/**
 * Sandbox execution pipeline (GAP-03/04/05/06 + wrapper-exec-response/v1):
 * stage the assigned root's pinned revision as a git archive, then execute it
 * inside the agent's ONE session sandbox (Q4=B) via the wrapper. The typed
 * exec evidence record it returns is THE record the loop reasons over:
 *   { attempt, bump_to_memory_mib, duration_ms, exit_code, sandbox_id,
 *     status ∈ {pass,fail,not-run,unsupported}, stdout_tail_16k,
 *     stderr_tail_16k }
 */

/**
 * @param {object} opts
 * @param {string} opts.cwd             registered repository root
 * @param {string} opts.composeFile     wrapper compose file
 * @param {string} opts.command         sandbox command (1-4096 chars)
 * @param {AbortSignal} [opts.signal]
 * @param {SessionSandboxManager} [opts.manager]  session sandbox manager (created when omitted)
 * @param {string} [opts.agentId]       registry row id of the executing agent
 * @param {string} [opts.agentSlug]     registry slug (e.g. "worker")
 * @param {number} [opts.attempt]       1-based attempt counter (GAP-07 attempt N/M)
 * @param {number|null} [opts.bumpToMemoryMib]  one-shot OOM bump outlet (1024 or null)
 * @param {string|null} [opts.parentMessageId]
 * @param {string} [opts.runId]
 * @param {function} [opts.onChunk]     chunk-channel consumer (display/transcript only)
 * @param {function} [opts.spawnFactory]
 */
export async function runSandboxCommand({
    cwd, composeFile, command, signal,
    manager = null, agentId = null, agentSlug = 'worker',
    attempt = 1, bumpToMemoryMib = null, parentMessageId = null,
    runId = '', onChunk = null, spawnFactory,
    callId = null, timeoutMs = null, sandboxId = null,
}) {
    void timeoutMs; void sandboxId;
    if (!command.trim() || command.length > 4096) throw new Error('Provide a sandbox command of 1–4096 characters.');
    const root = await realpath(cwd);
    const { stdout: gitRoot } = await run('git', ['rev-parse', '--show-toplevel'], { cwd: root, signal });
    if (await realpath(gitRoot.trim()) !== root) throw new Error('Sandbox execution requires a registered Git repository root.');
    const { stdout: hash } = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, signal });
    const revision = hash.trim();
    const { stdout: archive } = await run('git', ['archive', '--format=tar.gz', revision], {
        cwd: root, encoding: 'buffer', maxBuffer: maxArchiveBytes, signal,
    });

    const sandboxManager = manager ?? new SessionSandboxManager();
    const evidence = await sandboxManager.exec({
        agentId: agentId ?? `unregistered-${randomUUID()}`,
        agentSlug,
        composeFile: path.resolve(composeFile),
        archive,
        revision,
        command,
        signal,
        attempt,
        bumpToMemoryMib,
        parentMessageId,
        callId,
        runId,
        onChunk,
        spawnFactory,
    });
    return { revision, ...evidence };
}

export { SessionSandboxManager, classifyExecFailure, isOomSignature, isDependencySignature, cliSideEvidence, OOM_BUMP_MEMORY_MIB } from '../sandbox/sandbox-manager.mjs';
