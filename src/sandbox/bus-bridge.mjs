/**
 * Emission seam for the central event bus (src/events/, owned by the cli-core
 * shard) and the typed-status translation module (src/orchestration/loop/,
 * owned by the cli-loop shard).
 *
 * Both producers land in the SAME parallel wave as this shard (interface-lock
 * emission-contract/v1.0 + typed-status/v1). To stay loadable and testable
 * before, during, and after the sibling modules land, this seam resolves them
 * lazily with bounded feature detection. A missing or failing bus is a
 * DISPLAY/TRANSCRIPT degradation only: it is reported once to stderr and
 * never fails the caller (AC-20: emissions are an observable pipeline, not a
 * correctness backstop). Tests and deterministic callers may inject a
 * publisher directly (publish-only contract: `(recordType, fields) => void`).
 */

let injectedPublisher = null;
let resolution = null;
let warned = false;

export const RECORDS = Object.freeze({
    A_INIT: 'A_init',
    B_REGISTRY_ROW: 'B_registry_row',
    C_AGENT_CARD: 'C_agent_card',
    D_A2A_MESSAGE: 'D_a2a_message',
    E_SANDBOX: 'E_sandbox',
    F_RESULT: 'F_result',
    G_DEP_RECOVERY: 'G_dep_recovery',
    H_OOM: 'H_oom',
});

export const EVENTS = Object.freeze({
    TOOL_CALL_STARTED: 'tool-call.started',
    TOOL_CALL_OUTPUT_CHUNK: 'tool-call.output_chunk',
    DEP_INSTALL_OUTPUT_CHUNK: 'dep.install_output_chunk',
});

/** Inject a deterministic publisher (tests). Reset with `null` to auto-resolve. */
export function injectPublisher(fn) {
    injectedPublisher = typeof fn === 'function' ? fn : null;
    resolution = null;
}

/** Publish one emission record/event through the bus seam. Never throws. */
export async function publishRecord(recordType, fields) {
    try {
        const publish = await resolvePublisher();
        if (typeof publish !== 'function') return false;
        publish(recordType, fields);
        return true;
    } catch (error) {
        warnOnce(`[bahulam:events] emission ${recordType} not delivered: ${error?.message || error}`);
        return false;
    }
}

async function resolvePublisher() {
    if (typeof injectedPublisher === 'function') return injectedPublisher;
    if (!resolution) resolution = locatePublisher();
    return resolution;
}

async function locatePublisher() {
    const candidates = [
        ['../events/bus.mjs', ['publishRecord', 'publish']],
        ['../events/index.mjs', ['publishRecord', 'publish', 'emit']],
        ['../events/emission-core.mjs', ['publishRecord']],
    ];
    for (const [specifier, keys] of candidates) {
        let mod;
        try { mod = await import(specifier); }
        catch (error) {
            if (error.code === 'ERR_MODULE_NOT_FOUND') continue;
            throw error;
        }
        if (!mod) continue;
        for (const key of keys) {
            const candidate = mod[key];
            if (typeof candidate === 'function') {
                return wrapRecordPublisher(candidate, key);
            }
        }
        const def = mod.default;
        if (typeof def?.publishRecord === 'function') return wrapRecordPublisher(def.publishRecord.bind(def), 'default.publishRecord');
        if (typeof def?.publish === 'function') return wrapRecordPublisher(def.publish.bind(def), 'default.publish');
        if (typeof def?.emit === 'function') return wrapRecordPublisher(def.emit.bind(def), 'default.emit');
        if (typeof mod.EmissionCore === 'function') return bindEmissionCore(mod.EmissionCore);
    }
    warnOnce('[bahulam:events] central event bus not present in this build; emissions are skipped.');
    return null;
}

/**
 * Bind cli-core's EmissionCore (records A-K + USER + events) to this seam's
 * publish contract. Outside a run this creates a private core (records are
 * still redacted + routed to an in-process bus); cli-loop's run lifecycle
 * replaces this binding via injectPublisher with the run's own core.
 */
function bindEmissionCore(EmissionCoreClass) {
    let core = null;
    const chunkSeq = new Map();
    const getCore = () => {
        if (!core) core = new EmissionCoreClass();
        return core;
    };
    return (recordType, fields) => {
        const emission = getCore();
        switch (recordType) {
            case 'A_init': return emission.init(fields);
            case 'B_registry_row': return emission.registryRow(fields);
            case 'C_agent_card': return emission.agentCard(fields);
            case 'D_a2a_message': return emission.a2aMessage(fields);
            case 'E_sandbox': return emission.sandbox(fields);
            case 'F_result': return emission.result(fields);
            case 'G_dep_recovery': return typeof emission.depRecovery === 'function' ? emission.depRecovery(fields) : undefined;
            case 'H_oom': return typeof emission.oom === 'function' ? emission.oom(fields) : undefined;
            case 'tool-call.started': return typeof emission.toolCallStarted === 'function' ? emission.toolCallStarted(fields) : undefined;
            case 'dep.install_output_chunk': return typeof emission.depInstallOutputChunk === 'function' ? emission.depInstallOutputChunk(fields) : undefined;
            case 'tool-call.output_chunk': {
                const callId = fields.call_id ?? fields.tool_call_id ?? '';
                const seq = Number.isInteger(fields.seq) ? fields.seq : (chunkSeq.get(callId) ?? 0);
                chunkSeq.set(callId, seq + 1);
                return emission.toolCallOutputChunk({
                    ts: fields.ts,
                    channel: fields.stream ?? fields.channel ?? 'stdout',
                    run_id: fields.run_id ?? '',
                    agent_id: fields.agent_id ?? '',
                    tool_call_id: callId,
                    seq,
                    payload: fields.chunk ?? fields.payload ?? '',
                    flush: 'line',
                });
            }
            default:
                return undefined;
        }
    };
}

/**
 * Normalize a live bus function to the single publish contract this shard
 * uses: `(recordType, fields) => void`. The bus receives a record
 * `{ type, ts, ...fields }` so every consumer sees a stable envelope.
 */
function wrapRecordPublisher(fn, label) {
    if (label.endsWith('publishRecord')) {
        return (recordType, fields) => fn(recordType, fields);
    }
    if (label.endsWith('emit')) {
        return (recordType, fields) => fn({ type: recordType, ts: new Date().toISOString(), ...fields });
    }
    if (label.endsWith('publish')) {
        return (recordType, fields) => {
            try {
                const ret = fn({ type: recordType, ts: new Date().toISOString(), ...fields });
                if (ret === false) throw new Error('bus refused the record');
            } catch (error) {
                try { fn(recordType, fields); }
                catch { throw error; }
            }
        };
    }
    return fn;
}

function warnOnce(detail) {
    if (warned) return;
    warned = true;
    try { process.stderr.write(`${detail}\n`); } catch { /* stderr closed: nothing to do */ }
}