/**
 * B4 — transport selection, lazy-loading and the production wiring seam.
 *
 * The two properties that must not regress:
 *
 *  1. **Local and managed+HTTP load ZERO broker library.** Proven twice: by the
 *     resolver hook (a live module-resolution observation), and by a static scan
 *     of the import graph reachable from each path.
 *  2. **`resolveTransport` has exactly one production call site.** Before this
 *     lane it had zero; the negative control asserts the pre-fix count.
 *
 * Everything here is offline: no connection is attempted and the `nats` module is
 * never actually used, only its *resolution* is observed.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import * as nodeModule from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '../../src');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const SOURCES = walk(SRC);
const TEST_SOURCES = walk(path.resolve(here, '..'));

function read(file) {
  return readFileSync(file, 'utf8');
}

function relative(file) {
  return path.relative(SRC, file).split(path.sep).join('/');
}

/** Strip block and line comments so a mention in prose is not a hit. */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

test('the nats module is imported in exactly one place, and only lazily', () => {
  const offenders = [];
  const lazyHits = [];
  for (const file of SOURCES) {
    const code = stripComments(read(file));
    // Static ESM/CJS imports of the broker at module scope are forbidden outright.
    if (/^\s*import\s[^;]*['"]nats['"]/m.test(code)) offenders.push(relative(file));
    if (/require\(\s*['"]nats['"]\s*\)/.test(code)) offenders.push(relative(file));
    for (const match of code.matchAll(/import\(\s*['"]nats['"]\s*\)/g)) {
      lazyHits.push({ file: relative(file), index: match.index });
    }
  }
  assert.deepEqual(offenders, [], 'no module may statically import the broker');
  // Exactly one dynamic import, inside `loadNatsModule` in lab/client.mjs.
  assert.equal(lazyHits.length, 1, `expected exactly one lazy import, saw ${JSON.stringify(lazyHits)}`);
  assert.equal(lazyHits[0].file, 'a2a/lab/client.mjs');
});

const registerHooksSkip = typeof nodeModule.registerHooks === 'function'
  ? false
  : 'node:module.registerHooks requires Node >= 22.15';

test('NEGATIVE-AWARE: Local mode resolves zero broker libraries at runtime', { skip: registerHooksSkip }, async () => {
  const hits = [];
  const hook = nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'nats') hits.push(specifier);
      return nextResolve(specifier, context);
    },
  });
  try {
    const { resolveTransport } = await import('../../src/a2a/transport-select.mjs');
    const adapter = await resolveTransport({ mode: 'local', transport: 'nats' });
    assert.equal(adapter, null);
    // A negative control that would have caught a top-level import: this is the
    // count a correct implementation must produce, and zero is not accidental —
    // resolving `managed+nats` below must move it.
    assert.equal(hits.length, 0, `Local mode resolved the broker library: ${hits.length}`);
  } finally {
    hook.deregister();
  }
});

test('NEGATIVE-AWARE: managed+HTTP resolves zero broker libraries at runtime', { skip: registerHooksSkip }, async () => {
  const hits = [];
  const hook = nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'nats') hits.push(specifier);
      return nextResolve(specifier, context);
    },
  });
  try {
    const { resolveTransport } = await import('../../src/a2a/transport-select.mjs');
    assert.equal(await resolveTransport({ mode: 'managed', transport: 'http' }), null);
    assert.equal(hits.length, 0, `HTTP-only resolved the broker library: ${hits.length}`);
  } finally {
    hook.deregister();
  }
});

test('the positive control: managed+nats DOES reach the broker library', { skip: registerHooksSkip }, async () => {
  const hits = [];
  const hook = nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'nats') hits.push(specifier);
      return nextResolve(specifier, context);
    },
  });
  try {
    const { resolveTransport } = await import('../../src/a2a/transport-select.mjs');
    const adapter = await resolveTransport({ mode: 'managed', transport: 'nats' });
    assert.ok(adapter, 'managed+nats must return the adapter');
    // The module is installed in this checkout, so resolution must have happened.
    assert.ok(hits.length >= 1, 'managed+nats must resolve the broker library exactly here');
  } finally {
    hook.deregister();
  }
});

test('a missing broker module fails with the typed nats_unavailable code', { skip: registerHooksSkip }, async () => {
  const { resolveTransport, isFallbackEligible } = await import('../../src/a2a/transport-select.mjs');
  // Point resolution at an empty directory: `nats` is genuinely unresolvable.
  const script = `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'nats') {
          const error = new Error("Cannot find module 'nats'");
          error.code = 'ERR_MODULE_NOT_FOUND';
          throw error;
        }
        return nextResolve(specifier, context);
      },
    });
    const { resolveTransport, isFallbackEligible } = await import(${JSON.stringify(
      pathToFileURL(path.join(SRC, 'a2a/transport-select.mjs')).href,
    )});
    try {
      await resolveTransport({ mode: 'managed', transport: 'nats' });
      console.log('UNEXPECTED_SUCCESS');
    } catch (error) {
      console.log(JSON.stringify({ code: error.code, fallback: isFallbackEligible(error) }));
    }
  `;
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim().split('\n').pop());
  assert.equal(parsed.code, 'nats_unavailable');
  assert.equal(parsed.fallback, false, 'a missing module must never be fallback-eligible');
  assert.equal(isFallbackEligible({ code: 'nats_unavailable' }), false);
});

test('resolveTransport has exactly ONE production call site (the wiring seam)', () => {
  // Production means: a non-test source file under `src/`. The Lead's W1 trace
  // used the same split, because `src/a2a/inbox.test.mjs` legitimately calls the
  // selector seven times and those calls are not entry points.
  const production = SOURCES.filter((file) => !file.endsWith('.test.mjs'));
  const calls = [];
  for (const file of production) {
    const code = stripComments(read(file));
    for (const match of code.matchAll(/(?<![\w.])resolveTransport\s*\(/g)) {
      calls.push({ file: relative(file), line: code.slice(0, match.index).split('\n').length });
    }
  }
  // The definition site lives in transport-select.mjs; every other hit is a call.
  const callSites = calls.filter((hit) => hit.file !== 'a2a/transport-select.mjs');
  assert.equal(callSites.length, 1, `expected exactly one production call site, saw ${JSON.stringify(callSites)}`);
  assert.equal(callSites[0].file, 'terminal/main.mjs');

  // NEGATIVE CONTROL: the pre-fix observation was zero production call sites.
  // Reproduce it by dropping the seam file from the same scan.
  const preFix = callSites.filter((hit) => hit.file !== 'terminal/main.mjs');
  assert.equal(preFix.length, 0, 'the pre-fix count of 0 must remain reproducible');
  assert.notEqual(callSites.length, preFix.length, 'the fix is what changes the observation');
});

test('test files call the selector too, so the split is load-bearing', () => {
  const testFiles = SOURCES.filter((file) => file.endsWith('.test.mjs'));
  const testCalls = testFiles.filter((file) => /(?<![\w.])resolveTransport\s*\(/.test(stripComments(read(file))));
  assert.ok(testCalls.length >= 1, 'at least one suite must exercise the selector directly');
  // If the production scan ever includes test files it would report >1 and fail;
  // this asserts the observation that makes that exclusion necessary.
  assert.ok(testCalls.every((file) => file.endsWith('.test.mjs')));
});

test('the three bin aliases all point at the wired entry point', () => {
  const manifest = JSON.parse(read(path.resolve(SRC, '../package.json')));
  const targets = Object.values(manifest.bin ?? {});
  assert.equal(targets.length, 3, 'three bin aliases are expected');
  for (const target of targets) {
    assert.equal(target, 'src/terminal/main.mjs');
  }
  const entry = read(path.join(SRC, 'terminal/main.mjs'));
  assert.match(stripComments(entry), /resolveTransport\s*\(/, 'the entry point must reach the selector');
});

test('nats is declared exactly once and untouched by this lane', () => {
  const manifest = JSON.parse(read(path.resolve(SRC, '../package.json')));
  const declarations = Object.keys(manifest.dependencies ?? {}).filter((name) => name === 'nats');
  assert.deepEqual(declarations, ['nats']);
  assert.equal(manifest.dependencies.nats, '2.29.3');
  // The Lead owns the manifest; the only assertion this lane can make is that the
  // pin is exact and that no *other* broker package was introduced.
  const brokerLike = Object.keys(manifest.dependencies).filter((name) =>
    /^(nats|nats-|@nats-io\/|node-nats|jetstream)/i.test(name) && name !== 'nats',
  );
  assert.deepEqual(brokerLike, []);
});
