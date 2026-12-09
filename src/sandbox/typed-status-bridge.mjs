/**
 * Typed-status seam (interface-lock typed-status/v1): maps the wrapper
 * ExecStatus onto the locked F.status value set { pass, fail, not-run,
 * unsupported } and derives the run terminal-reason edge for infra errors.
 *
 * The canonical translation module lives in `src/orchestration/loop/`
 * (cli-loop shard — import only, never edited from this shard). This seam
 * lazy-resolves it with feature detection and falls back to the byte-for-byte
 * locked mapping below while the sibling module is still landing; the fallback
 * is the same mapping the lock pins, so behavior is identical either way.
 */

export const TYPED_STATUS_VALUES = Object.freeze(['pass', 'fail', 'not-run', 'unsupported']);
export const WRAPPER_STATUS_VALUES = Object.freeze(['passed', 'failed', 'error']);

const LOCAL_MAP = Object.freeze({ passed: 'pass', failed: 'fail', error: 'fail' });

let resolution = null;

/**
 * Translate one typed exec status into the F.status value set.
 * `not-run` / `unsupported` are cli-side classifications (no wrapper
 * round-trip) and pass through unchanged.
 */
export async function translateWrapperStatus(wrapperStatus) {
    const status = String(wrapperStatus || '');
    if (status === 'not-run' || status === 'unsupported') return status;
    const table = await resolveMapping();
    const mapped = table[status];
    if (!mapped) throw new Error(`Unknown wrapper ExecStatus: ${wrapperStatus}`);
    return mapped;
}

/** Infra-error edge: wrapper `error` classifies the run as fail + infra_error. */
export function terminalReasonFor(wrapperStatus) {
    return wrapperStatus === 'error' ? 'infra_error' : null;
}

export function isTypedStatus(value) {
    return TYPED_STATUS_VALUES.includes(value);
}

async function resolveMapping() {
    if (!resolution) {
        resolution = locateMapping();
    }
    return resolution;
}

async function locateMapping() {
    const candidates = [
        ['../orchestration/loop/typed-status.mjs', ['translateWrapperStatus', 'wrapperToFStatus', 'mapWrapperStatus']],
        ['../orchestration/loop/index.mjs', ['translateWrapperStatus', 'wrapperToFStatus', 'mapWrapperStatus']],
    ];
    for (const [specifier, keys] of candidates) {
        let mod;
        try { mod = await import(specifier); }
        catch (error) {
            if (error.code === 'ERR_MODULE_NOT_FOUND') continue;
            throw error;
        }
        if (!mod) continue;
        const chosen = keys.find(key => typeof mod[key] === 'function');
        if (chosen) return composeMapping(mod[chosen]);
        const def = mod.default;
        if (typeof def === 'function') return composeMapping(def);
        for (const key of keys) {
            if (typeof def?.[key] === 'function') return composeMapping(def[key].bind(def));
        }
    }
    return LOCAL_MAP;
}

function composeMapping(translate) {
    const table = {};
    for (const status of WRAPPER_STATUS_VALUES) {
        table[status] = String(translate(status));
    }
    return table;
}