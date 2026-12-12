import { spawn } from 'node:child_process';

/**
 * Wrapper client — the cli-side consumer of the LOCKED wrapper surfaces
 * (interface-lock wrapper-response/v1 + chunk-channel/v1):
 *
 *  - wrapper-response/v1: a single JSON object printed on wrapper stdout as
 *    the FINAL line (after all chunk lines) with { sandbox_id, exit_code,
 *    status ∈ {passed,failed,error}, stdout[-16KiB], stderr[-16KiB],
 *    duration_ms }. This is the ONLY JSON the exec loop reasons over; its
 *    shape is unchanged by this cycle (AMEND-02-ROUTE step 3).
 *  - chunk-channel/v1 (GAP-06, TUI-Q3=D): NDJSON `output_chunk` lines on BOTH
 *    streams with the locked wire envelope { ts, kind:"output_chunk", channel
 *    ∈ {stdout,stderr}, run_id, agent_id, tool_call_id, seq, payload, flush:
 *    "line" }. Chunks are DISPLAY/TRANSCRIPT-ONLY: this client never feeds
 *    chunk payloads back into the exec result. It forwards them to `onChunk`
 *    (the event-bus derivation point) and discards them from the response.
 *  - cli-side child deadline 180s (AbortController + kill of the in-flight
 *    compose run wrapper, no orphans); chunk payloads capped at 8KiB;
 *    only the final response line is fully buffered.
 */

const WRAPPER_DEADLINE_MS = 180_000;
const MAX_CHUNK_PAYLOAD_BYTES = 8 * 1024;
const MAX_STDOUT_BYTES = 256 * 1024;
const KILL_GRACE_MS = 5_000;

export const WRAPPER_STATUS_VALUES = Object.freeze(['passed', 'failed', 'error']);

export class WrapperTimeoutError extends Error {
    constructor() { super(`OpenSandbox wrapper deadline exceeded (${WRAPPER_DEADLINE_MS}ms).`); this.name = 'WrapperTimeoutError'; }
}

export class WrapperOutputError extends Error {
    constructor() { super('OpenSandbox execution output exceeded the limit.'); this.name = 'WrapperOutputError'; }
}

export class WrapperUnavailableError extends Error {
    constructor() { super('OpenSandbox execution unavailable or setup failed. Check the sandbox server and wrapper logs.'); this.name = 'WrapperUnavailableError'; }
}

export class WrapperProtocolError extends Error {
    constructor(detail) { super(`OpenSandbox returned an invalid execution result: ${detail}`); this.name = 'WrapperProtocolError'; }
}

export class WrapperExitError extends Error {
    constructor(detail) { super(`The OpenSandbox wrapper exited unexpectedly: ${detail}`); this.name = 'WrapperExitError'; }
}

/** True when a stdout/stderr line is a chunk-channel NDJSON envelope. */
export function parseChunkEnvelope(line) {
    if (!line) return null;
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return null;
    let value;
    try { value = JSON.parse(trimmed); }
    catch { return null; }
    if (!value || typeof value !== 'object' || value.kind !== 'output_chunk') return null;
    if (value.channel !== 'stdout' && value.channel !== 'stderr') return null;
    if (typeof value.payload !== 'string') return null;
    const capped = value.payload.length > MAX_CHUNK_PAYLOAD_BYTES
        ? value.payload.slice(0, MAX_CHUNK_PAYLOAD_BYTES)
        : value.payload;
    return {
        ts: typeof value.ts === 'string' ? value.ts : new Date().toISOString(),
        kind: 'output_chunk',
        channel: value.channel,
        run_id: String(value.run_id ?? ''),
        agent_id: String(value.agent_id ?? ''),
        tool_call_id: String(value.tool_call_id ?? ''),
        seq: Number.isInteger(value.seq) ? value.seq : 0,
        payload: capped,
        truncated: capped.length < value.payload.length,
        flush: value.flush === 'line' ? 'line' : 'line',
    };
}

/** Parse + validate the final wrapper-response/v1 JSON line. */
export function parseFinalResponseLine(line) {
    let envelope;
    try { envelope = JSON.parse(String(line || '').trim()); }
    catch { throw new WrapperProtocolError('final response line is not JSON'); }
    if (!envelope || typeof envelope !== 'object') throw new WrapperProtocolError('final response line is not an object');
    if (!Number.isInteger(envelope.duration_ms) || envelope.duration_ms < 0) {
        throw new WrapperProtocolError('missing duration_ms');
    }
    if (!Number.isInteger(envelope.exit_code)) throw new WrapperProtocolError('missing exit_code');
    if (typeof envelope.sandbox_id !== 'string' || !envelope.sandbox_id) throw new WrapperProtocolError('missing sandbox_id');
    if (!WRAPPER_STATUS_VALUES.includes(envelope.status)) throw new WrapperProtocolError(`unknown status ${JSON.stringify(envelope.status)}`);
    if (typeof envelope.stdout !== 'string') throw new WrapperProtocolError('missing stdout tail');
    if (typeof envelope.stderr !== 'string') throw new WrapperProtocolError('missing stderr tail');
    return envelope;
}

/**
 * Execute one sandbox command through the wrapper child process.
 *
 * @param {object} opts
 * @param {string}  opts.composeFile   absolute path to the wrapper compose file
 * @param {Buffer}  opts.archive       pinned repo archive (tar.gz) for stdin
 * @param {string}  opts.command       sandbox command (1-4096 chars)
 * @param {AbortSignal} [opts.signal]  caller cancellation signal
 * @param {object}  [opts.runContext]  WORKBENCH_RUN_CONTEXT fields {run_id, agent_id, tool_call_id, attempt}
 * @param {function} [opts.onChunk]   (envelope) => void — chunk-channel consumer (display/transcript only)
 * @param {function} [opts.spawnFactory] injectable spawn (tests)
 * @param {object}  [opts.env]
 * @returns {Promise<object>} the validated wrapper-response/v1 envelope + run facts
 */
export async function runWrapperCommand({
    composeFile, archive, command, signal,
    runContext = {}, onChunk = null,
    spawnFactory = spawn, env = process.env,
}) {
    if (!command || !String(command).trim() || String(command).length > 4096) {
        throw new Error('Provide a sandbox command of 1–4096 characters.');
    }
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => deadlineController.abort(), WRAPPER_DEADLINE_MS);
    deadlineTimer.unref?.();
    const abort = signal ? AbortSignal.any([signal, deadlineController.signal]) : deadlineController.signal;
    const childEnv = {
        ...env,
        PYTHONUNBUFFERED: '1',
        WORKBENCH_RUN_CONTEXT: JSON.stringify({
            run_id: String(runContext.run_id ?? ''),
            agent_id: String(runContext.agent_id ?? ''),
            tool_call_id: String(runContext.tool_call_id ?? ''),
            attempt: Number.isInteger(runContext.attempt) ? runContext.attempt : 1,
        }),
    };

    return new Promise((resolve, reject) => {
        const child = spawnFactory('docker', ['compose', '-f', composeFile, 'run', '--rm', '-T', '--no-deps',
            'wrapper', 'python', '-m', 'opensandbox_wrapper.workbench', '--', String(command)],
        { signal: abort, windowsHide: true, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });

        let settled = false;
        let stdoutBytes = 0;
        let stdoutRest = '';
        let candidateFinal = '';
        const chunkLines = [];
        const noise = [];
        let killTimer = null;

        const fail = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadlineTimer);
            if (killTimer) clearTimeout(killTimer);
            try { child.kill('SIGINT'); } catch { /* already gone */ }
            killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, KILL_GRACE_MS);
            killTimer.unref?.();
            reject(error);
        };

        child.stdin.on('error', () => {});

        const consumeLine = (line, channel) => {
            const envelope = parseChunkEnvelope(line);
            if (envelope) {
                chunkLines.push(envelope);
                if (typeof onChunk === 'function') {
                    try { onChunk(envelope); } catch { /* consumer errors are display-side only */ }
                }
                return;
            }
            if (channel === 'stdout') candidateFinal = line;
            else noise.push(line);
        };

        child.stdout.on('data', chunk => {
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_STDOUT_BYTES) return fail(new WrapperOutputError());
            stdoutRest += chunk.toString('utf8');
            const lines = stdoutRest.split('\n');
            stdoutRest = lines.pop();
            for (const line of lines) consumeLine(line, 'stdout');
        });

        const stderrRest = { value: '' };
        function consumePending(text, channel) {
            stderrRest.value += text;
            const lines = stderrRest.value.split('\n');
            stderrRest.value = lines.pop();
            for (const line of lines) consumeLine(line, channel);
        }

        child.stderr.on('data', chunk => consumePending(chunk.toString('utf8'), 'stderr'));

        child.once('error', error => {
            if (abort.aborted) return fail(new WrapperUnavailableError());
            return fail(new WrapperExitError(error.message));
        });

        child.once('close', (codeIn) => {
            if (settled) return;
            clearTimeout(deadlineTimer);
            if (killTimer) clearTimeout(killTimer);
            if (stdoutRest.trim()) consumeLine(stdoutRest, 'stdout');
            if (stderrRest.value.trim()) { const l = stderrRest.value.split('\n'); for (const line of l) if (line.trim()) consumeLine(line, 'stderr'); }
            if (abort.aborted) return fail(new WrapperTimeoutError());
            if (codeIn !== 0) return fail(new WrapperUnavailableError());
            let envelope;
            try { envelope = parseFinalResponseLine(candidateFinal); }
            catch (error) { return fail(error); }
            settled = true;
            resolve({ envelope, chunkLines, stderrNoise: noise });
        });

        child.stdin.end(archive);
    });
}

/**
 * Persistent wrapper session (M4): reuse ONE OpenSandbox FactorySession across
 * multiple commands. The wrapper runs `workbench.py --serve`, which reads the
 * repo archive once, initializes one session, then loops over newline-delimited
 * JSON command records, emitting one wrapper-response/v1 per command. This
 * client keeps the `docker compose run` process + its stdin pipe alive and
 * demultiplexes the responses.
 */
export class PersistentWrapperSession {
    #child = null;
    #stdoutRest = '';
    #stderrRest = '';
    #current = null;   // { onChunk, resolve, reject, noise:[] }
    #settled = false;
    #starting = null;

    constructor({ composeFile, archive, env = process.env, spawnFactory = spawn, deadlineMs = WRAPPER_DEADLINE_MS }) {
        this.composeFile = composeFile;
        this.archive = archive;
        this.env = env;
        this.spawnFactory = spawnFactory || spawn;
        this.deadlineMs = deadlineMs;
    }

    /** Spawn `workbench.py --serve` and upload the repo archive (framed). */
    start() {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#abortAll(new WrapperTimeoutError());
                this.close();
            }, WRAPPER_DEADLINE_MS);
            this.#starting = { resolve, reject, timer };
            let child;
            try { child = this.spawnFactory('docker', [
                'compose', '-f', this.composeFile, 'run', '--rm', '-T', '--no-deps',
                'wrapper', 'python', '-m', 'opensandbox_wrapper.workbench', '--serve',
            ], { windowsHide: true, env: { ...this.env, PYTHONUNBUFFERED: '1' }, stdio: ['pipe', 'pipe', 'pipe'] }); }
            catch (error) { this.#abortAll(error); return; }
            this.#child = child;
            child.stdin.on('error', () => {});
            child.stdout.on('data', chunk => this.#feed(chunk, 'stdout'));
            child.stderr.on('data', chunk => this.#feed(chunk, 'stderr'));
            child.once('error', error => this.#abortAll(new WrapperExitError(error.message)));
            child.once('close', () => this.#onClose());

            const lenBuf = Buffer.alloc(4);
            lenBuf.writeUInt32BE(this.archive.length, 0);
            try {
                child.stdin.write(lenBuf);
                child.stdin.write(this.archive);
            } catch (error) {
                this.#abortAll(error);
                this.close();
                return;
            }
        });
    }

    /** Run one command over the persistent session; resolve with the envelope. */
    exec(command, runContext = {}, onChunk = null, signal = null) {
        if (!this.#child || this.#settled) return Promise.reject(new WrapperUnavailableError());
        if (signal?.aborted) return Promise.reject(new WrapperUnavailableError());
        return new Promise((resolve, reject) => {
            if (this.#current) { reject(new WrapperProtocolError('overlapping persistent exec')); return; }
            const abort = () => { this.#resolveCurrentError(new WrapperUnavailableError()); this.close(); };
            this.#current = { onChunk, resolve, reject, noise: [], signal, abort };
            signal?.addEventListener('abort', abort, { once: true });

            // per-command client deadline, mirroring the one-shot wrapper deadline
            const deadline = setTimeout(() => {
                if (this.#current) {
                    this.#resolveCurrentError(new WrapperTimeoutError());
                    this.close();
                }
            }, this.deadlineMs);
            this.#current.deadline = deadline;

            const record = JSON.stringify({
                command: String(command),
                run_id: String(runContext.run_id ?? ''),
                agent_id: String(runContext.agent_id ?? ''),
                tool_call_id: String(runContext.tool_call_id ?? ''),
            });
            try { this.#child.stdin.write(record + '\n'); }
            catch (error) { this.#resolveCurrentError(error); this.close(); }
        });
    }

    /** Tear down the persistent wrapper (sandbox destroyed on stdin EOF). */
    close() {
        if (!this.#child) return;
        this.#settled = true;
        const child = this.#child;
        this.#child = null;
        try { child.stdin.end(); } catch { /* already closed */ }
        const interrupt = setTimeout(() => { try { child.kill('SIGINT'); } catch { /* gone */ } }, 1000);
        interrupt.unref?.();
        const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
        kill.unref?.();
        child.once('close', () => { clearTimeout(interrupt); clearTimeout(kill); });
        this.#abortAll(new WrapperUnavailableError());
    }

    #feed(text, channel) {
        if (channel === 'stdout') this.#stdoutRest += text;
        else this.#stderrRest += text;
        const joined = channel === 'stdout' ? this.#stdoutRest : this.#stderrRest;
        const lines = joined.split('\n');
        const tail = lines.pop();
        if (Buffer.byteLength(tail, 'utf8') > MAX_STDOUT_BYTES || lines.some(line => Buffer.byteLength(line, 'utf8') > MAX_STDOUT_BYTES)) {
            this.#resolveCurrentError(new WrapperOutputError());
            this.close();
            return;
        }
        if (channel === 'stdout') this.#stdoutRest = tail;
        else this.#stderrRest = tail;
        for (const line of lines) this.#line(line, channel);
    }

    #line(line, channel) {
        const cur = this.#current;
        if (!cur) {
            if (channel === 'stdout' && this.#starting) {
                try {
                    const ready = JSON.parse(line);
                    if (ready?.kind === 'wrapper_ready' && typeof ready.sandbox_id === 'string' && ready.sandbox_id) {
                        const start = this.#starting;
                        this.#starting = null;
                        clearTimeout(start.timer);
                        start.resolve(this);
                    }
                } catch { /* startup diagnostics are not protocol replies */ }
            }
            return;
        }
        const chunk = parseChunkEnvelope(line);
        if (chunk) {
            if (typeof cur.onChunk === 'function') { try { cur.onChunk(chunk); } catch { /* display-side */ } }
            return;
        }
        if (channel === 'stdout') {
            try {
                const envelope = parseFinalResponseLine(line);
                this.#resolveCurrent({ envelope, chunkLines: [], stderrNoise: cur.noise });
            } catch { cur.noise.push(line); }
        } else {
            cur.noise.push(line);
        }
    }

    #resolveCurrent(result) {
        const cur = this.#current;
        if (!cur) return;
        this.#current = null;
        if (cur.deadline) clearTimeout(cur.deadline);
        cur.signal?.removeEventListener('abort', cur.abort);
        cur.resolve(result);
    }

    #clearCurrent() {
        const cur = this.#current;
        if (!cur) return;
        this.#current = null;
        if (cur.deadline) clearTimeout(cur.deadline);
        cur.signal?.removeEventListener('abort', cur.abort);
    }

    #abortAll(error) {
        this.#settled = true;
        const start = this.#starting;
        if (start) {
            this.#starting = null;
            clearTimeout(start.timer);
            start.reject(error);
        }
        const cur = this.#current;
        if (cur) this.#resolveCurrentError(error);
    }

    #resolveCurrentError(error) {
        const cur = this.#current;
        if (!cur) return;
        this.#current = null;
        if (cur.deadline) clearTimeout(cur.deadline);
        cur.signal?.removeEventListener('abort', cur.abort);
        cur.reject(error);
    }

    #onClose() {
        const wasSettled = this.#settled;
        this.#settled = true;
        this.#child = null;
        if (this.#starting) {
            const start = this.#starting;
            this.#starting = null;
            clearTimeout(start.timer);
            start.reject(new WrapperUnavailableError());
        }
        if (this.#current && !wasSettled) this.#resolveCurrentError(new WrapperUnavailableError());
    }
}
