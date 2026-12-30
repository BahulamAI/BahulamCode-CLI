/**
 * Experimental offline TUI cache model for D4. Production integration is deferred.
 * Tests measure decisions only. The launcher does not consult this module and
 * scripts/build-tui-runtime.mjs still invokes Cargo on every build invocation.
 *
 * Design constraints
 * ------------------
 * * No `node:fs`, no `node:child_process`, no clock, no randomness. A decision
 *   that depends on wall-clock time is not reproducible, and an unreproducible
 *   cache key is a cache that silently misses.
 * * Every dimension is an explicit argument. There is deliberately no
 *   `process.env` read and no default to `os.homedir()`: a cache key that can
 *   pick up ambient state cannot be asserted.
 * * Unknown/colliding inputs are refused, never defaulted. A missing lock digest
 *   must not silently hash as the empty string — that is how a stale cache gets
 *   reused across a dependency change.
 */

import { createHash } from 'node:crypto';

/** Bumped whenever the KEY COMPOSITION changes, so old entries cannot match. */
export const CACHE_KEY_VERSION = 'bahulam-tui-cache/v1';

/**
 * Typed refusal. Every rejection carries a `code` so a suite can assert a NAMED
 * cause instead of matching free text.
 */
export class CacheInputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CacheInputError';
    this.code = code;
    this.permanent = true;
  }
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CacheInputError('cache_input_invalid', `${label} must be a non-empty string`);
  }
  return value;
}

function requireDigest(value, label) {
  // One concept, one code: a malformed AND an empty digest are both
  // `cache_digest_invalid`. Delegating the empty case to `requireText` would
  // report the same defect under two different codes depending on the input.
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new CacheInputError('cache_digest_invalid', `${label} must be a 64-char lowercase sha256 hex digest`);
  }
  return value;
}

/** Stable JSON with sorted keys, so a digest never depends on property order. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Dimension 1 — dependency cache key
// ---------------------------------------------------------------------------

/**
 * The five dimensions the plan fixes for the dependency cache:
 * **manifest, lock, platform, toolchain, image digest**.
 *
 * `platform` is split into `platform` + `arch` because `linux/amd64` and
 * `linux/arm64` produce different native artifacts and sharing a cache between
 * them is the classic "works on my machine" failure.
 *
 * Changing ANY dimension changes the key; changing none leaves it identical.
 * That is asserted per-dimension by the suite, not in aggregate.
 *
 * @param {{manifest: string, lock: string, platform: string, arch: string,
 *          toolchain: string, imageDigest: string}} inputs
 * @returns {string} 64-char sha256 hex
 */
export function dependencyCacheKey(inputs) {
  const parts = {
    version: CACHE_KEY_VERSION,
    kind: 'dependency',
    manifest: requireDigest(inputs?.manifest, 'manifest'),
    lock: requireDigest(inputs?.lock, 'lock'),
    platform: requireText(inputs?.platform, 'platform'),
    arch: requireText(inputs?.arch, 'arch'),
    toolchain: requireText(inputs?.toolchain, 'toolchain'),
    imageDigest: requireDigest(inputs?.imageDigest, 'imageDigest'),
  };
  return sha256(canonicalJson(parts));
}

// ---------------------------------------------------------------------------
// Dimension 2 — Rust build key
// ---------------------------------------------------------------------------

/**
 * The inputs that legitimately force a Rust recompile (plan §70):
 * **sources, embedded assets, build scripts, flags, toolchain, lock digest**.
 *
 * Note what is NOT here: any JavaScript/TypeScript path. That omission is the
 * whole point of requirement 1 — a Node-only edit cannot change this key, so it
 * cannot trigger a build.
 *
 * Each group is an array of `[path, digest]` pairs hashed in SORTED order, so a
 * filesystem enumeration that returns entries in a different order produces the
 * same key.
 *
 * @param {{sources: Array<[string,string]>, assets: Array<[string,string]>,
 *          buildScripts: Array<[string,string]>, flags: string[],
 *          toolchain: string, lockDigest: string}} inputs
 * @returns {string} 64-char sha256 hex
 */
export function rustInputKey(inputs) {
  const group = (entries, label) => {
    if (!Array.isArray(entries)) {
      throw new CacheInputError('cache_input_invalid', `${label} must be an array of [path, digest] pairs`);
    }
    return entries
      .map((entry) => {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw new CacheInputError('cache_input_invalid', `${label} entries must be [path, digest]`);
        }
        return [requireText(entry[0], `${label} path`), requireDigest(entry[1], `${label} digest`)];
      })
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  };
  if (!Array.isArray(inputs?.flags)) {
    throw new CacheInputError('cache_input_invalid', 'flags must be an array of strings');
  }
  const parts = {
    version: CACHE_KEY_VERSION,
    kind: 'rust',
    sources: group(inputs?.sources, 'sources'),
    assets: group(inputs?.assets, 'assets'),
    buildScripts: group(inputs?.buildScripts, 'buildScripts'),
    // Flags are order-SIGNIFICANT: `--release -C opt-level=3` is not the same
    // build as the reverse, so they are hashed unsorted.
    flags: inputs.flags.map((flag) => requireText(flag, 'flag')),
    toolchain: requireText(inputs?.toolchain, 'toolchain'),
    lockDigest: requireDigest(inputs?.lockDigest, 'lockDigest'),
  };
  return sha256(canonicalJson(parts));
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/** The three effects a decision may request. `none` is the steady state. */
export const ACTIONS = Object.freeze(['none', 'restart', 'rebuild']);

/**
 * Decide what a launch must do, given the current keys and the previous record.
 *
 * | previous | dependency key | rust key | decision |
 * |---|---|---|---|
 * | absent (first use) | any | any | `rebuild` |
 * | present | changed | changed | `rebuild` (dependencies refresh first) |
 * | present | changed | same | `restart` + dependency refresh, **zero** Rust builds |
 * | present | same | changed | `rebuild` |
 * | present | same | same | `none` — **zero** builds, zero invalidation |
 *
 * A Node-only edit changes neither key, so it lands on `none`: the terminal is
 * relaunched, Rust is not rebuilt. That is requirement 1, and it is a consequence
 * of the key composition rather than a special case.
 *
 * @param {{dependencyKey?: string, rustKey: string,
 *          previous?: {dependencyKey: string, rustKey: string} | null}} state
 * @returns {{action: 'none'|'restart'|'rebuild', buildRust: boolean,
 *            refreshDependencies: boolean, invalidate: string[],
 *            timings: {refreshMs: number, rebuildMs: number, restartMs: number}}}
 */
export function decideBuild({ dependencyKey, rustKey, previous = null } = {}) {
  const currentRust = requireDigest(rustKey, 'rustKey');
  const currentDependency = dependencyKey === undefined
    ? null
    : requireDigest(dependencyKey, 'dependencyKey');

  const timings = { refreshMs: 0, rebuildMs: 0, restartMs: 0 };

  // First use: nothing is cached, so the only correct decision is a full build.
  if (!previous) {
    return {
      action: 'rebuild',
      buildRust: true,
      refreshDependencies: true,
      invalidate: ['first_use'],
      timings,
    };
  }

  const previousRust = requireDigest(previous.rustKey, 'previous.rustKey');
  const previousDependency = previous.dependencyKey === undefined || previous.dependencyKey === null
    ? null
    : requireDigest(previous.dependencyKey, 'previous.dependencyKey');

  const invalidate = [];
  if (currentDependency !== null && previousDependency !== null
      && currentDependency !== previousDependency) {
    invalidate.push('dependency');
  }
  const rustChanged = currentRust !== previousRust;
  if (rustChanged) invalidate.push('rust');

  const refreshDependencies = invalidate.includes('dependency');

  if (rustChanged) {
    // A Rust change necessarily produces a new binary, so it also restarts.
    return {
      action: 'rebuild',
      buildRust: true,
      refreshDependencies,
      invalidate,
      timings,
    };
  }
  if (refreshDependencies) {
    // Dependencies moved but the Rust inputs did not: refresh and restart with
    // ZERO Rust builds (requirement 7's second half).
    return {
      action: 'restart',
      buildRust: false,
      refreshDependencies: true,
      invalidate,
      timings,
    };
  }
  return {
    action: 'none',
    buildRust: false,
    refreshDependencies: false,
    invalidate,
    timings,
  };
}

/**
 * Apply observed durations to a decision and render the report line.
 *
 * The plan requires refresh/rebuild/restart durations to be PRINTED, not merely
 * computed, and an unchanged path to report 0 for rebuild. So an unchanged
 * decision keeps `rebuildMs: 0` even if the caller passes a non-zero measurement
 * for a build that did not happen — a reported build time for a skipped build is
 * a lie, and it is the kind of lie a human reads as "it rebuilt".
 *
 * @param {object} decision result of `decideBuild`
 * @param {{refreshMs?: number, rebuildMs?: number, restartMs?: number}} measured
 */
export function withTimings(decision, measured = {}) {
  if (!decision || !ACTIONS.includes(decision.action)) {
    throw new CacheInputError('cache_decision_invalid', 'withTimings requires a valid decision');
  }
  const nonNegative = (value, label) => {
    if (value === undefined) return 0;
    if (!Number.isFinite(value) || value < 0) {
      throw new CacheInputError('cache_timing_invalid', `${label} must be a non-negative number`);
    }
    return value;
  };
  const timings = {
    refreshMs: decision.refreshDependencies ? nonNegative(measured.refreshMs, 'refreshMs') : 0,
    // A skipped build reports 0 regardless of what was measured.
    rebuildMs: decision.buildRust ? nonNegative(measured.rebuildMs, 'rebuildMs') : 0,
    restartMs: decision.action === 'none' ? 0 : nonNegative(measured.restartMs, 'restartMs'),
  };
  return Object.freeze({ ...decision, timings });
}

/**
 * Render the required human-readable durations line.
 *
 * Returns a non-empty string containing all three labels, so "reported" can be
 * asserted as a string observation rather than inferred from an object.
 */
export function formatTimings(decision) {
  const t = decision?.timings;
  if (!t) throw new CacheInputError('cache_decision_invalid', 'formatTimings requires a decision with timings');
  return `refresh ${t.refreshMs}ms, rebuild ${t.rebuildMs}ms, restart ${t.restartMs}ms`;
}

// ---------------------------------------------------------------------------
// Private storage (requirements 4, 5, 8)
// ---------------------------------------------------------------------------

/**
 * The directories a session must never write into. Resolved from EXPLICIT inputs
 * so the guard itself has no ambient dependency.
 */
export function forbiddenRoots({ home, etcRoot = '/etc', checkouts = [] } = {}) {
  const roots = [requireText(home, 'home'), requireText(etcRoot, 'etcRoot')];
  for (const checkout of checkouts) roots.push(requireText(checkout, 'checkout'));
  return roots;
}

function normalise(p) {
  // Resolve `.` and `..` segments BEFORE any containment test. A raw prefix
  // comparison on `/tmp/state/../../etc/passwd` would report "inside /tmp/state"
  // while the path actually resolves to /etc/passwd — that is the whole bypass.
  const raw = String(p);
  const absolute = raw.startsWith('/');
  const out = [];
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length > 0) out.pop();
      else if (!absolute) out.push('..'); // a relative path climbing above its base
      continue;
    }
    out.push(segment);
  }
  const joined = out.join('/');
  if (absolute) return `/${joined}`;
  return joined.length === 0 ? '.' : joined;
}

function isInside(root, candidate) {
  const parent = normalise(root);
  const child = normalise(candidate);
  return child === parent || child.startsWith(`${parent}/`);
}

/**
 * Per-session private root. Refuses anything under a forbidden root.
 *
 * There is no default for `stateRoot`: a function that silently falls back to
 * `~/.bahulam` is precisely the "global home write" requirement 4 forbids, and a
 * default would make the failure invisible in every test that did not opt out.
 *
 * @param {{stateRoot: string, sessionId: string,
 *          home: string, etcRoot?: string, checkouts?: string[]}} options
 */
export function sessionLayout({ stateRoot, sessionId, home, etcRoot = '/etc', checkouts = [] }) {
  const root = requireText(stateRoot, 'stateRoot');
  // A session id is a path segment: separators, traversal or an empty value would
  // escape the root, so all are reported under ONE code.
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(sessionId)
      || sessionId === '.' || sessionId === '..') {
    throw new CacheInputError('session_id_invalid', `sessionId is not a safe path segment: ${JSON.stringify(sessionId)}`);
  }
  const session = sessionId;
  const forbidden = forbiddenRoots({ home, etcRoot, checkouts });
  const candidates = {
    root: `${normalise(root)}/${session}`,
    home: `${normalise(root)}/${session}/home`,
    config: `${normalise(root)}/${session}/xdg/config`,
    cache: `${normalise(root)}/${session}/xdg/cache`,
    history: `${normalise(root)}/${session}/history.jsonl`,
    target: `${normalise(root)}/${session}/rust-target`,
  };
  for (const [name, value] of Object.entries(candidates)) {
    for (const blocked of forbidden) {
      if (isInside(blocked, value)) {
        throw new CacheInputError(
          'session_root_forbidden',
          `session ${name} path escapes into a forbidden root ${blocked}: ${value}`,
        );
      }
    }
  }
  return Object.freeze(candidates);
}

/**
 * The Rust target directory, asserted to sit OUTSIDE the editable checkout.
 *
 * Requirement 8: compiling inside the source tree pollutes it, breaks the
 * "private storage" promise, and makes a clean-tree check unreliable. The
 * existing `scripts/build-tui-runtime.mjs` builds into `rust/target` — INSIDE the
 * tree — which is why this function exists as an explicit, assertable policy.
 *
 * @param {{session: {target: string}, editableRoot: string}} options
 */
export function privateTargetDir({ session, editableRoot }) {
  const target = requireText(session?.target, 'session.target');
  const editable = requireText(editableRoot, 'editableRoot');
  if (isInside(editable, target)) {
    throw new CacheInputError(
      'rust_target_in_tree',
      `Rust target directory must be outside the editable tree: ${target} is inside ${editable}`,
    );
  }
  return normalise(target);
}

/**
 * Two sessions must not share history or config, and one must not be able to read
 * the other's history file by path.
 *
 * @param {object} first layout from `sessionLayout`
 * @param {object} second layout from `sessionLayout`
 */
export function sessionsAreIsolated(first, second) {
  for (const key of ['root', 'home', 'config', 'cache', 'history', 'target']) {
    const a = requireText(first?.[key], `first.${key}`);
    const b = requireText(second?.[key], `second.${key}`);
    if (normalise(a) === normalise(b)) return false;
    // Neither session's history may live inside the other's root.
    if (isInside(a, b) || isInside(b, a)) return false;
  }
  return true;
}

/** True when `candidate` lies under any forbidden root (used by the write audit). */
export function escapesToForbidden(candidate, { home, etcRoot = '/etc', checkouts = [] }) {
  return forbiddenRoots({ home, etcRoot, checkouts }).some((root) => isInside(root, candidate));
}
