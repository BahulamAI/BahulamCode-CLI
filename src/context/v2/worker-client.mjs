import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';

export const WORKER_PROTOCOL = '1.0';
export const FRAME_LIMIT = 1024 * 1024;
const DIAGNOSTIC_LIMIT = 16 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const CODE_OPERATIONS = ['index', 'restore', 'retrieve', 'graph'];
const TEXT_OPERATIONS = ['index', 'restore', 'retrieve'];

function failure(code, message) {
    return Object.assign(new Error(message), { code: `ERR_KNOWLEDGE_WORKER_${code}` });
}

function exactKeys(value, keys) {
    return value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function sameIdentity(actual, expected) {
    const keys = ['engine', 'schema', 'projectHash', 'revision'];
    return exactKeys(actual, keys) && keys.every(key => actual[key] === expected[key]);
}

function validCodeResult(operation, result, delivery, deliveryBudget) {
    const measured = value => Number.isFinite(value) && value >= 0;
    const count = value => Number.isSafeInteger(value) && value >= 0;
    if (operation === 'graph') {
        return exactKeys(result, ['revision', 'total', 'results', 'next_offset'])
            && typeof result.revision === 'string' && count(result.total) && Array.isArray(result.results)
            && (result.next_offset === null || count(result.next_offset));
    }
    if (operation === 'retrieve') {
        const summary = result.deliverySummary;
        const bounded = delivery && deliveryBudget !== undefined;
        const validSummary = !bounded || (exactKeys(summary,
            ['status', 'selectedGroups', 'omittedGroups', 'tokenOmittedGroups', 'missingRoles', 'budgetLimited'])
            && ['complete', 'partial', 'empty', 'budget_limited'].includes(summary.status)
            && count(summary.selectedGroups) && count(summary.omittedGroups) && count(summary.tokenOmittedGroups)
            && summary.tokenOmittedGroups <= summary.omittedGroups
            && summary.budgetLimited === (summary.omittedGroups > 0)
            && Array.isArray(summary.missingRoles) && summary.missingRoles.every(role => typeof role === 'string')
            && result.deliveryTokens <= deliveryBudget);
        return exactKeys(result, ['retrieval', 'packed', 'packed_wire_tokens', 'engineMs', 'packingMs',
            'compactionMs', 'tokenizationMs', ...(delivery ? ['deliveryText', 'deliveryTokens'] : []),
            ...(bounded ? ['deliverySummary'] : [])])
            && Array.isArray(result.retrieval?.groups) && Array.isArray(result.packed?.groups)
            && Array.isArray(result.packed?.compact_context)
            && count(result.packed_wire_tokens) && measured(result.engineMs) && measured(result.packingMs)
            && measured(result.compactionMs) && measured(result.tokenizationMs)
            && (!delivery || (typeof result.deliveryText === 'string' && count(result.deliveryTokens)))
            && validSummary;
    }
    return exactKeys(result, ['fingerprint', 'generation', 'artifactSha256', 'reusedBlobs', 'newBlobs', 'engineMs', 'memory'])
        && [result.fingerprint, result.generation, result.artifactSha256].every(value =>
            typeof value === 'string' && SHA256.test(value))
        && measured(result.engineMs) && count(result.reusedBlobs) && count(result.newBlobs)
        && (result.memory === null || (exactKeys(result.memory, ['rssBytes', 'peakRssBytes'])
            && count(result.memory.rssBytes) && count(result.memory.peakRssBytes)));
}

function validTextResult(operation, result, budget, application) {
    const count = value => Number.isSafeInteger(value) && value >= 0;
    if (operation === 'retrieve') {
        const keys = ['module', 'revision', 'fingerprint', 'route', 'status', 'candidates', 'citations', 'omitted',
            'context', 'tokens', 'engineMs', 'packingMs'];
        if (application) keys.push('formatMs', 'countMs');
        return exactKeys(result, keys) && result.module === 'text-project-context' && typeof result.revision === 'string'
            && SHA256.test(result.fingerprint) && ['bm25', 'fts5', 'exact'].includes(result.route)
            && ['delivered', 'partial', 'empty', 'budget_limited'].includes(result.status)
            && Array.isArray(result.candidates) && Array.isArray(result.citations) && Array.isArray(result.omitted)
            && typeof result.context === 'string' && count(result.tokens) && result.tokens <= budget
            && Number.isFinite(result.engineMs) && Number.isFinite(result.packingMs)
            && (!application || (Number.isFinite(result.formatMs) && Number.isFinite(result.countMs)));
    }
    const keys = ['module', 'fingerprint', 'databaseSha256', 'metadataSha256', 'documents', 'engineMs',
        'memory', 'reuse', 'changes', 'excluded'];
    return exactKeys(result, keys) && result.module === 'text-project-context'
        && [result.fingerprint, result.databaseSha256, result.metadataSha256]
            .every(value => typeof value === 'string' && SHA256.test(value))
        && count(result.documents) && Number.isFinite(result.engineMs)
        && count(result.excluded) && result.reuse && result.changes;
}

export function encodeWorkerFrame(frame) {
    const bytes = Buffer.from(JSON.stringify(frame) + '\n', 'utf8');
    if (bytes.length > FRAME_LIMIT) throw failure('LIMIT', 'Worker request exceeds the frame limit.');
    return bytes;
}

export async function startCodeWorker({
    interpreter, script, runtimeDirectory, expectedBuild, admission, projectRoot, revision,
    startupMs = 5000, requestMs = 30000, shutdownMs = 2000, codeProfile = false, textProfile = false, verifyQuery,
}) {
    if (codeProfile && textProfile) throw failure('CONFIG', 'Select one worker profile.');
    const operations = textProfile ? TEXT_OPERATIONS : codeProfile ? CODE_OPERATIONS : [];
    const profiled = codeProfile || textProfile;
    const identity = admission.verifyRetrieval(projectRoot, revision);
    if (![interpreter, script, runtimeDirectory].every(value => path.isAbsolute(value))
        || !SHA256.test(expectedBuild)) {
        throw failure('CONFIG', 'The worker requires trusted absolute runtime paths and a build digest.');
    }
    let cwd;
    let executable;
    let entry;
    try {
        cwd = realpathSync.native(runtimeDirectory);
        executable = realpathSync.native(interpreter);
        entry = realpathSync.native(script);
    } catch {
        throw failure('START', 'A trusted knowledge worker runtime path is unavailable.');
    }
    for (const item of [cwd, executable, entry, interpreter, script]) {
        const relative = path.relative(projectRoot, item);
        if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
            throw failure('CONFIG', 'Knowledge worker tooling cannot come from the admitted project.');
        }
    }
    if (createHash('sha256').update(readFileSync(entry)).digest('hex') !== expectedBuild) {
        throw failure('PROTOCOL', 'The worker entry point does not match the expected build.');
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(SYSTEMROOT|WINDIR|SYSTEMDRIVE)$/i.test(key)));
    // Keep the venv launcher path even when it resolves to a shared Python binary.
    const child = spawn(interpreter, ['-I', '-B', entry, ...(profiled ? ['--code-profile'] : [])], {
        cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...env, TMP: cwd, TEMP: cwd, TMPDIR: cwd },
    });
    let pending;
    let failed;
    let exited = false;
    let closed = false;
    let diagnosticBytes = 0;
    let buffered = Buffer.alloc(0);
    const exit = new Promise(resolve => child.once('close', (code, signal) => {
        exited = true;
        if (!closed || pending) fail(failure('EXIT', 'The knowledge worker exited unexpectedly.'));
        resolve({ code, signal });
    }));

    function fail(error) {
        if (failed) return;
        failed = error;
        if (pending) {
            clearTimeout(pending.timer);
            pending.reject(error);
            pending = undefined;
        }
        if (!exited) child.kill('SIGKILL');
    }

    function accept(frame, responseStarted) {
        if (!exactKeys(frame, ['version', 'id', 'operation', 'identity', 'result'])
            || !pending || frame.version !== WORKER_PROTOCOL || frame.id !== pending.id
            || frame.operation !== pending.operation || !sameIdentity(frame.identity, identity)) {
            throw failure('PROTOCOL', 'Worker response did not match its request.');
        }
        const result = frame.result;
        if (frame.operation === 'hello') {
            const capabilities = profiled ? ['inspect', ...CODE_OPERATIONS] : ['inspect'];
            if (!exactKeys(result, ['build', 'capabilities']) || result.build !== expectedBuild
                || !Array.isArray(result.capabilities) || result.capabilities.length !== capabilities.length
                || capabilities.some((value, i) => result.capabilities[i] !== value)) {
                throw failure('PROTOCOL', 'Worker build or capabilities did not match.');
            }
        } else if (operations.includes(frame.operation)) {
            const rejected = exactKeys(result, ['error']) && ['INTEGRITY', 'INVALID', 'BUDGET', 'UNAVAILABLE'].includes(result.error);
            if (rejected) {
                clearTimeout(pending.timer);
                const reject = pending.reject;
                pending = undefined;
                reject(failure(result.error, textProfile ? 'V2 Text operation failed.' : 'V2 Code operation failed.'));
                return;
            }
            if (!(textProfile ? validTextResult(frame.operation, result, pending.deliveryBudget, pending.application)
                : validCodeResult(frame.operation, result, pending.delivery, pending.deliveryBudget))) {
                throw failure('PROTOCOL', 'Invalid worker operation result.');
            }
        } else if (!exactKeys(result, ['status']) || result.status !== 'ok') {
            throw failure('PROTOCOL', 'Worker result did not match the operation schema.');
        }
        clearTimeout(pending.timer);
        const resolve = pending.resolve;
        const protocolMs = performance.now() - pending.started;
        const responseValidationMs = performance.now() - responseStarted;
        const requestSerializationMs = pending.requestSerializationMs;
        pending = undefined;
        resolve(operations.includes(frame.operation)
            ? { ...result, protocolMs, requestSerializationMs, responseValidationMs } : result);
    }

    child.once('error', () => fail(failure('START', 'The knowledge worker could not start.')));
    child.stdin.on('error', () => fail(failure('EXIT', 'The knowledge worker input closed.')));
    child.stderr.on('data', chunk => {
        diagnosticBytes += chunk.length;
        if (diagnosticBytes > DIAGNOSTIC_LIMIT) fail(failure('LIMIT', 'Worker diagnostics exceeded the byte limit.'));
    });
    child.stdout.on('data', chunk => {
        if (failed) return;
        const newline = chunk.indexOf(0x0a);
        if (buffered.length + (newline === -1 ? chunk.length : newline + 1) > FRAME_LIMIT) {
            fail(failure('LIMIT', 'Worker response exceeds the frame limit.'));
            return;
        }
        if (newline === -1) {
            buffered = Buffer.concat([buffered, chunk]);
            return;
        }
        try {
            if (newline !== chunk.length - 1) throw failure('PROTOCOL', 'Unexpected trailing worker output.');
            const bytes = Buffer.concat([buffered, chunk.subarray(0, newline)]);
            buffered = Buffer.alloc(0);
            const responseStarted = performance.now();
            accept(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), responseStarted);
        } catch (error) {
            fail(error.code ? error : failure('PROTOCOL', 'Worker returned an invalid JSON frame.'));
        }
    });

    function send(operation, deadline, payload) {
        if (failed) throw failed;
        if (pending) throw failure('BUSY', 'The knowledge worker already has an active request.');
        const id = randomUUID();
        const serializeStarted = performance.now();
        const frame = encodeWorkerFrame({ version: WORKER_PROTOCOL, id, operation, identity,
            ...(payload === undefined ? {} : { payload }) });
        const requestSerializationMs = performance.now() - serializeStarted;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => fail(failure('TIMEOUT', 'Knowledge worker deadline expired.')), deadline);
            pending = { id, operation, timer, resolve, reject, started: performance.now(),
                requestSerializationMs, delivery: payload?.delivery === true, deliveryBudget: payload?.tokenBudget,
                application: payload?.application === true };
            child.stdin.write(frame);
        });
    }

    try {
        await send('hello', startupMs);
    } catch (error) {
        fail(error);
        await exit;
        throw error;
    }
    function invoke(enabled, operation, project, commit, payload) {
        if (closed || !enabled || !operations.includes(operation)) {
            throw failure('UNAVAILABLE', 'Worker operation unavailable for this profile.');
        }
        const verify = operation === 'index' ? admission.verifyIndex
            : (operation === 'retrieve' || operation === 'graph') && verifyQuery
                ? verifyQuery : admission.verifyRetrieval;
        if (!sameIdentity(verify(project, commit), identity)) throw failure('SCOPE', 'Invalid worker operation scope.');
        return send(operation, requestMs, payload);
    }
    return Object.freeze({
        code: (...args) => invoke(codeProfile, ...args),
        text: (...args) => invoke(textProfile, ...args),
        inspect(project, commit) {
            if (closed) throw failure('CLOSED', 'The knowledge worker is closed.');
            if (pending) throw failure('BUSY', 'The knowledge worker already has an active request.');
            const current = admission.verifyRetrieval(project, commit);
            if (!sameIdentity(current, identity)) throw failure('SCOPE', 'The request differs from the worker binding.');
            return send('inspect', requestMs);
        },
        async close() {
            if (closed) return exit;
            closed = true;
            try {
                await send('shutdown', shutdownMs);
                child.stdin.end();
                const timer = setTimeout(() => fail(failure('TIMEOUT', 'Knowledge worker shutdown deadline expired.')), shutdownMs);
                try {
                    const status = await exit;
                    if (failed) throw failed;
                    if (status.code !== 0) throw failure('EXIT', 'The knowledge worker did not exit cleanly.');
                } finally { clearTimeout(timer); }
            } catch (error) {
                fail(error);
                await exit;
                throw error;
            }
        },
    });
}
