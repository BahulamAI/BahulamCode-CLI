/**
 * D4 — the TUI cache and rebuild decision matrix.
 *
 * The plan's D4 is "Node edit causes zero Rust builds, changed Rust input causes
 * one, second unchanged launch zero. No global home writes." Each of those is a
 * statement about a DECISION, so these tests drive `src/terminal/tui-cache.mjs`
 * directly rather than pretending to observe a compiler.
 *
 * **No Rust is compiled here.** `cargo` is not installed on this host and running
 * it would write; every assertion below is over the pure decision function. Where
 * a real build would be required, the test says so instead of faking it.
 *
 * Every positive has a paired negative control that changes exactly one input and
 * requires the same predicate to flip, so a decision function that ignored its
 * inputs could not pass.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ACTIONS,
  CACHE_KEY_VERSION,
  CacheInputError,
  canonicalJson,
  decideBuild,
  dependencyCacheKey,
  escapesToForbidden,
  forbiddenRoots,
  formatTimings,
  privateTargetDir,
  rustInputKey,
  sessionLayout,
  sessionsAreIsolated,
  withTimings,
} from '../../src/terminal/tui-cache.mjs';

const D = (char) => char.repeat(64);

const DEPENDENCIES = {
  manifest: D('a'),
  lock: D('b'),
  platform: 'linux',
  arch: 'x64',
  toolchain: '1.95.0',
  imageDigest: D('c'),
};

const RUST = {
  sources: [['src/main.rs', D('d')], ['src/transcript_archive.rs', D('e')]],
  assets: [['assets/theme.json', D('f')]],
  buildScripts: [['build.rs', D('1')]],
  flags: ['--release', '--locked'],
  toolchain: '1.95.0',
  lockDigest: D('b'),
};

const dependencyKey = () => dependencyCacheKey(DEPENDENCIES);
const rustKey = () => rustInputKey(RUST);

// ---------------------------------------------------------------------------
// Requirement 1 — a Node-only edit causes ZERO Rust builds
// ---------------------------------------------------------------------------

test('a Node-only edit leaves the Rust key unchanged and decides no build', () => {
  // A Node edit changes NO input this key hashes: not sources, assets, build
  // scripts, flags, toolchain or the lock digest.
  const before = rustKey();
  const after = rustKey(); // the Node file is simply not an input
  assert.equal(after, before);

  const decision = decideBuild({
    dependencyKey: dependencyKey(),
    rustKey: after,
    previous: { dependencyKey: dependencyKey(), rustKey: before },
  });
  assert.equal(decision.action, 'none');
  assert.equal(decision.buildRust, false, 'a Node edit must never build Rust');
  assert.deepEqual(decision.invalidate, []);
});

test('NEGATIVE CONTROL: a changed Rust source decides exactly one rebuild', () => {
  const before = rustKey();
  const after = rustInputKey({
    ...RUST,
    sources: [['src/main.rs', D('9')], ['src/transcript_archive.rs', D('e')]],
  });
  assert.notEqual(after, before);
  const decision = decideBuild({
    dependencyKey: dependencyKey(),
    rustKey: after,
    previous: { dependencyKey: dependencyKey(), rustKey: before },
  });
  assert.equal(decision.action, 'rebuild');
  assert.equal(decision.buildRust, true);
  assert.deepEqual(decision.invalidate, ['rust']);
});

test('every Rust input group independently invalidates the key', () => {
  const mutations = {
    sources: { ...RUST, sources: [['src/main.rs', D('2')], ['src/transcript_archive.rs', D('e')]] },
    assets: { ...RUST, assets: [['assets/theme.json', D('3')]] },
    buildScripts: { ...RUST, buildScripts: [['build.rs', D('4')]] },
    flags: { ...RUST, flags: ['--release', '--locked', '-C', 'opt-level=3'] },
    toolchain: { ...RUST, toolchain: '1.96.0' },
    lockDigest: { ...RUST, lockDigest: D('5') },
  };
  for (const [name, mutated] of Object.entries(mutations)) {
    assert.notEqual(rustInputKey(mutated), rustKey(), `${name} must change the Rust key`);
    const decision = decideBuild({
      dependencyKey: dependencyKey(),
      rustKey: rustInputKey(mutated),
      previous: { dependencyKey: dependencyKey(), rustKey: rustKey() },
    });
    assert.equal(decision.action, 'rebuild', `${name} must decide a rebuild`);
  }
  // ...and an unrelated field that is NOT hashed changes nothing.
  assert.equal(rustInputKey({ ...RUST, unrelated: 'ignored' }), rustKey());
});

// ---------------------------------------------------------------------------
// Requirement 2 — an unchanged relaunch does zero work
// ---------------------------------------------------------------------------

test('an unchanged relaunch decides zero builds and zero invalidation', () => {
  const decision = decideBuild({
    dependencyKey: dependencyKey(),
    rustKey: rustKey(),
    previous: { dependencyKey: dependencyKey(), rustKey: rustKey() },
  });
  assert.equal(decision.action, 'none');
  assert.equal(decision.buildRust, false);
  assert.equal(decision.refreshDependencies, false);
  assert.deepEqual(decision.invalidate, []);
  assert.equal(decision.timings.rebuildMs, 0);
  assert.equal(decision.timings.refreshMs, 0);
  assert.equal(decision.timings.restartMs, 0);
});

test('NEGATIVE CONTROL: the first launch (no previous record) DOES build', () => {
  const decision = decideBuild({ dependencyKey: dependencyKey(), rustKey: rustKey(), previous: null });
  assert.equal(decision.action, 'rebuild');
  assert.equal(decision.buildRust, true);
  assert.deepEqual(decision.invalidate, ['first_use']);
});

// ---------------------------------------------------------------------------
// Requirement 3 — each cache-key dimension, independently
// ---------------------------------------------------------------------------

test('each dependency dimension independently changes the key', () => {
  const base = dependencyKey();
  const mutations = {
    manifest: { ...DEPENDENCIES, manifest: D('6') },
    lock: { ...DEPENDENCIES, lock: D('7') },
    platform: { ...DEPENDENCIES, platform: 'darwin' },
    arch: { ...DEPENDENCIES, arch: 'arm64' },
    toolchain: { ...DEPENDENCIES, toolchain: '1.96.0' },
    imageDigest: { ...DEPENDENCIES, imageDigest: D('8') },
  };
  for (const [name, mutated] of Object.entries(mutations)) {
    assert.notEqual(dependencyCacheKey(mutated), base, `${name} must change the dependency key`);
  }
  assert.equal(dependencyCacheKey({ ...DEPENDENCIES }), base, 'identical inputs must reproduce the key');
  // Order-independent: a rebuilt object literal must hash the same.
  assert.equal(dependencyCacheKey(JSON.parse(JSON.stringify(DEPENDENCIES))), base);
});

test('NEGATIVE CONTROL: an unrelated field does not change the dependency key', () => {
  assert.equal(dependencyCacheKey({ ...DEPENDENCIES, unrelated: 'x', node: '22' }), dependencyKey());
});

test('the dependency key REFUSES a malformed or empty dimension instead of defaulting', () => {
  for (const field of ['manifest', 'lock', 'imageDigest']) {
    for (const bad of ['', 'nothex', D('A'), D('a').slice(0, 63)]) {
      assert.throws(
        () => dependencyCacheKey({ ...DEPENDENCIES, [field]: bad }),
        (error) => error.code === 'cache_digest_invalid',
        `${field}=${JSON.stringify(bad)} must be refused`,
      );
    }
  }
  for (const field of ['platform', 'arch', 'toolchain']) {
    assert.throws(
      () => dependencyCacheKey({ ...DEPENDENCIES, [field]: '' }),
      (error) => error.code === 'cache_input_invalid',
    );
  }
  // A missing whole object is refused, not treated as "all defaults".
  assert.throws(() => dependencyCacheKey(undefined), CacheInputError);
});

test('source ordering does not change the Rust key, but flags are order-significant', () => {
  const reordered = rustInputKey({
    ...RUST,
    sources: [...RUST.sources].reverse(),
    assets: [...RUST.assets].reverse(),
  });
  assert.equal(reordered, rustKey(), 'enumeration order must not invalidate a cache');

  const flagReorder = rustInputKey({ ...RUST, flags: [...RUST.flags].reverse() });
  assert.notEqual(flagReorder, rustKey(), 'flag order is meaningful');
});

test('the key composition is versioned', () => {
  assert.match(CACHE_KEY_VERSION, /^bahulam-tui-cache\/v\d+$/);
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
});

// ---------------------------------------------------------------------------
// Requirement 7 — image digest changes dependencies, not Rust
// ---------------------------------------------------------------------------

test('an image-digest change invalidates dependencies with ZERO Rust rebuild', () => {
  const decision = decideBuild({
    dependencyKey: dependencyCacheKey({ ...DEPENDENCIES, imageDigest: D('9') }),
    rustKey: rustKey(),
    previous: { dependencyKey: dependencyKey(), rustKey: rustKey() },
  });
  assert.equal(decision.action, 'restart');
  assert.equal(decision.buildRust, false, 'an image change must not rebuild Rust');
  assert.equal(decision.refreshDependencies, true);
  assert.deepEqual(decision.invalidate, ['dependency']);
});

test('NEGATIVE CONTROL: an image change WITH a Rust change does rebuild', () => {
  const decision = decideBuild({
    dependencyKey: dependencyCacheKey({ ...DEPENDENCIES, imageDigest: D('9') }),
    rustKey: rustInputKey({ ...RUST, lockDigest: D('0') }),
    previous: { dependencyKey: dependencyKey(), rustKey: rustKey() },
  });
  assert.equal(decision.action, 'rebuild');
  assert.equal(decision.buildRust, true);
  assert.deepEqual(decision.invalidate, ['dependency', 'rust'].sort());
});

// ---------------------------------------------------------------------------
// Requirement 6 — timings reported
// ---------------------------------------------------------------------------

test('an unchanged decision reports 0 for rebuild even if a duration was measured', () => {
  const decision = decideBuild({
    dependencyKey: dependencyKey(),
    rustKey: rustKey(),
    previous: { dependencyKey: dependencyKey(), rustKey: rustKey() },
  });
  // Passing a non-zero measurement for a build that did NOT happen must be
  // reported as 0: reporting a build time for a skipped build is a lie a human
  // reads as "it rebuilt".
  const timed = withTimings(decision, { rebuildMs: 9_999, refreshMs: 500, restartMs: 42 });
  assert.equal(timed.timings.rebuildMs, 0);
  assert.equal(timed.timings.refreshMs, 0);
  assert.equal(timed.timings.restartMs, 0);
});

test('a real rebuild reports the measured durations and renders them', () => {
  const decision = decideBuild({ dependencyKey: dependencyKey(), rustKey: rustKey(), previous: null });
  const timed = withTimings(decision, { rebuildMs: 12_345, refreshMs: 678, restartMs: 90 });
  assert.equal(timed.timings.rebuildMs, 12_345);
  assert.equal(timed.timings.refreshMs, 678);
  const line = formatTimings(timed);
  assert.match(line, /refresh 678ms/);
  assert.match(line, /rebuild 12345ms/);
  assert.match(line, /restart 90ms/);
});

test('NEGATIVE CONTROL: a negative or non-finite duration is refused', () => {
  const decision = decideBuild({ dependencyKey: dependencyKey(), rustKey: rustKey(), previous: null });
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 'fast']) {
    assert.throws(
      () => withTimings(decision, { rebuildMs: bad }),
      (error) => error.code === 'cache_timing_invalid',
      `rebuildMs=${String(bad)} must be refused`,
    );
  }
});

// ---------------------------------------------------------------------------
// Requirements 4, 5, 8 — private storage
// ---------------------------------------------------------------------------

const PRIVATE = {
  stateRoot: '/tmp/qlab-d4-state',
  sessionId: 'sess-abc123',
  home: '/home/tester',
  checkouts: ['/home/uday/work/axplusb/local_test/worktrees/plan_workbench_temporal_nats_r3/cli'],
};

test('a session layout lives entirely under its private state root', () => {
  const layout = sessionLayout(PRIVATE);
  for (const [name, value] of Object.entries(layout)) {
    assert.ok(value.startsWith('/tmp/qlab-d4-state/sess-abc123'), `${name} escaped the session root: ${value}`);
    assert.equal(escapesToForbidden(value, PRIVATE), false, `${name} must not be under a forbidden root`);
  }
  assert.ok(layout.history.endsWith('history.jsonl'));
  assert.ok(layout.target.endsWith('rust-target'));
});

test('NEGATIVE CONTROL: a state root under $HOME is refused', () => {
  assert.throws(
    () => sessionLayout({ ...PRIVATE, stateRoot: '/home/tester/.bahulam' }),
    (error) => error.code === 'session_root_forbidden',
  );
  // ...and the same guard rejects a checkout root, so "anything but HOME" is not enough.
  assert.throws(
    () => sessionLayout({ ...PRIVATE, stateRoot: PRIVATE.checkouts[0] }),
    (error) => error.code === 'session_root_forbidden',
  );
  // A sibling directory that merely SHARES A PREFIX with $HOME is legitimate:
  // `/home/tester-evil` is not inside `/home/tester`, and a guard that rejected it
  // would be a false positive.
  assert.doesNotThrow(() => sessionLayout({ ...PRIVATE, stateRoot: '/home/tester-evil' }));
});

test('NEGATIVE CONTROL: a traversing state root cannot slip past the guard', () => {
  // A raw prefix test would accept this: it starts with the private root, but it
  // resolves to /home/tester/.bahulam. Resolution must happen BEFORE containment.
  assert.throws(
    () => sessionLayout({ ...PRIVATE, stateRoot: '/tmp/qlab-d4-state/../../home/tester/.bahulam' }),
    (error) => error.code === 'session_root_forbidden',
  );
  assert.throws(
    () => sessionLayout({ ...PRIVATE, stateRoot: '/tmp/qlab-d4-state/../../etc' }),
    (error) => error.code === 'session_root_forbidden',
  );
  // And the private path itself still resolves cleanly (no false positive).
  assert.doesNotThrow(
    () => sessionLayout({ ...PRIVATE, stateRoot: '/tmp/qlab-d4-state/./nested/..' }),
  );
});

test('a session id that is not a path segment is refused', () => {
  for (const bad of ['../escape', 'a/b', '', '.', '..', 'a b']) {
    assert.throws(
      () => sessionLayout({ ...PRIVATE, sessionId: bad }),
      (error) => error.code === 'session_id_invalid',
    );
  }
});

test('two sessions are isolated and cannot read each other history', () => {
  const first = sessionLayout({ ...PRIVATE, sessionId: 'sess-one' });
  const second = sessionLayout({ ...PRIVATE, sessionId: 'sess-two' });
  assert.equal(sessionsAreIsolated(first, second), true);
  assert.notEqual(first.history, second.history);
  assert.notEqual(first.home, second.home);
  assert.notEqual(first.config, second.config);

  // NEGATIVE CONTROL: the same layout twice is NOT isolated.
  assert.equal(sessionsAreIsolated(first, sessionLayout({ ...PRIVATE, sessionId: 'sess-one' })), false);
});

test('the Rust target directory is outside the editable tree', () => {
  const layout = sessionLayout(PRIVATE);
  const target = privateTargetDir({ session: layout, editableRoot: PRIVATE.checkouts[0] });
  assert.ok(target.startsWith('/tmp/qlab-d4-state'));
  assert.equal(target.startsWith(PRIVATE.checkouts[0]), false);
});

test('NEGATIVE CONTROL: an in-tree target (the current build script behaviour) is refused', () => {
  // `scripts/build-tui-runtime.mjs` builds into `<repo>/rust/target`, which is
  // INSIDE the editable tree. The policy must reject exactly that shape.
  const layout = sessionLayout(PRIVATE);
  assert.throws(
    () => privateTargetDir({ session: layout, editableRoot: '/tmp/qlab-d4-state' }),
    (error) => error.code === 'rust_target_in_tree',
  );
  assert.throws(
    () => privateTargetDir({
      session: { target: `${PRIVATE.checkouts[0]}/rust/target` },
      editableRoot: PRIVATE.checkouts[0],
    }),
    (error) => error.code === 'rust_target_in_tree',
  );
});

test('the forbidden-root guard sees a parent of the candidate, not just an exact match', () => {
  const forbidden = forbiddenRoots({ home: '/home/tester', checkouts: ['/repo'] });
  assert.deepEqual(forbidden, ['/home/tester', '/etc', '/repo']);
  assert.equal(escapesToForbidden('/home/tester/.bahulam/history.jsonl', PRIVATE), true);
  assert.equal(escapesToForbidden('/home/tester', PRIVATE), true);
  assert.equal(escapesToForbidden('/etc/passwd', PRIVATE), true);
  assert.equal(escapesToForbidden(`${PRIVATE.checkouts[0]}/rust/target`, PRIVATE), true);
  // Negative control: a genuinely private path is not flagged.
  assert.equal(escapesToForbidden('/tmp/qlab-d4-state/sess/x', PRIVATE), false);
});

test('the three decisions are the complete action set', () => {
  assert.deepEqual([...ACTIONS], ['none', 'restart', 'rebuild']);
  for (const action of ACTIONS) {
    const decision = decideBuild({
      dependencyKey: dependencyKey(),
      rustKey: rustKey(),
      previous: { dependencyKey: dependencyKey(), rustKey: rustKey() },
    });
    assert.ok(ACTIONS.includes(decision.action));
    assert.equal(typeof decision.buildRust, 'boolean');
  }
});
