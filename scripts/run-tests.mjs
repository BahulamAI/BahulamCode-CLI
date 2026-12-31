#!/usr/bin/env node
/**
 * Test runner for @bahulam/code.
 *
 * Usage:
 *   node scripts/run-tests.mjs            # unit tests only (default, CI-safe)
 *   node scripts/run-tests.mjs --unit     # unit tests only
 *   node scripts/run-tests.mjs --integration  # integration tests only
 *   node scripts/run-tests.mjs --all      # unit + integration
 *
 * Every file matching `test/*.mjs` must appear in one of the lists below or in
 * SKIPPED with a stated reason. A file that is in neither is reported as an
 * orphan and fails the run: silently dropping a suite from the runner is how a
 * green build hid a runtime ReferenceError for several releases.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const unitOnly = args.includes('--unit');
const integrationOnly = args.includes('--integration');
const runAll = args.includes('--all');

const env = {
    ...process.env,
    BAHULAM_HOME: process.env.BAHULAM_HOME || mkdtempSync(path.join(realpathSync(tmpdir()), 'bahulam-code-test-home-')),
};

// ── Skips ────────────────────────────────────────────────────────────────────
// Not run, but NOT hidden: printed on every invocation so the gap stays visible.
// Only for suites that cannot execute here at all — never for "it fails".
const SKIPPED = new Map([
    ['test/test.mjs', 'legacy aggregate suite; imports src/ui/ink-app.mjs which no longer exists'],
    ['test/e2e-smoke.mjs', 'imports src/index.mjs which no longer exists'],
    ['test/phase0-latency-probe.mjs', 'latency benchmark, asserts no behaviour'],
    ['test/test-code-cards-browser.mjs', 'requires puppeteer (optional devDependency)'],
    ['test/test-design-browser.mjs', 'requires puppeteer (optional devDependency)'],
    ['test/test-dock-browser.mjs', 'requires puppeteer (optional devDependency)'],
    ['test/test-startup-browser.mjs', 'requires puppeteer (optional devDependency)'],
    ['test/test-transcript-browser.mjs', 'requires puppeteer (optional devDependency)'],
]);

// ── Unit tests ───────────────────────────────────────────────────────────────
// Self-contained: no network, no spawned long-running processes, no auth tokens.
// Must pass on any contributor machine with Node 22.21+ and `npm install`.
const UNIT_TESTS = [
    // ── `src/**` suites ──────────────────────────────────────────────────────
    // REGISTRATION NOTE (F18): the orphan guard used to scan `test/` only, so an
    // unregistered `src/**/*.test.mjs` silently never ran. All 43 src suites on disk are
    // now listed here (none needed a skip), and the guard scans `src/**` too, so a
    // newly-added src suite fails the run until someone classifies it. Registration is CI
    // wiring, NOT proof of execution: this worktree has no `node_modules`, so most suites
    // below fail ERR_MODULE_NOT_FOUND here and are only truly exercised once dependencies
    // are staged.
    'src/context/v2/workspace-search.test.mjs',
    // AC-16: the JetStream transport suite (nats-transport 13/13 with deps present).
    'src/a2a/inbox.test.mjs',
    // K-02 / AC-13: the Control Plane client contract. Asserts that Managed mode
    // CONSUMES the server-issued run/task/attempt/dispatch identity instead of minting
    // it locally. Before this registration the AC-13 fix had no CI protection at all.
    'src/a2a/control-plane-client.test.mjs',
    // AC-15: `--temporal` must refuse with a typed error naming the missing profile,
    // never a raw docker failure and never a silent success.
    'src/factory/compose.test.mjs',
    // K-02 / AC-13: the Workbench session feed, including `applyTurn`'s run-id handling.
    // NOTE: this suite imports `@a2a-js/sdk`, which is NOT vendored in this worktree
    // (there is no `node_modules` here at all). It is therefore REGISTERED here but
    // CANNOT EXECUTE in this checkout until dependencies are staged (`npm install`, or a
    // staged deps dir). Registration is the CI wiring, not proof of execution — do not
    // read its presence here as evidence that it passes in this worktree.
    'src/workbench/test/session-feed.test.mjs',
    // Agent card construction (skills[], local-workbench flagging) — pure, no I/O.
    'src/a2a/serve.test.mjs',
    // Knowledge-engine V1/V2 retriever selection, incl. version rejection ordering.
    'src/context/knowledge-engine.test.mjs',
    // V2 owner admission: committed-source isolation, project scope, index storage.
    'src/context/v2/admission.test.mjs',
    // V2 Code generation vs. frozen oracle artefacts, isolated generations.
    'src/context/v2/code.test.mjs',
    // Node V2 retrieval port: needs the `typescript` package (compiler bridge);
    // skips its 4 Python-oracle cases unless BAHULAM_V2_REFERENCE_PYTHON is set.
    'src/context/v2/node/port.test.mjs',
    // Worker client protocol: Python cases self-skip without BAHULAM_TEST_WORKER_PYTHON.
    'src/context/v2/worker-client.test.mjs',
    // Contract writer: J+K completion payloads and payload_sha256 determinism (AC-13).
    'src/contract/contract-writer.test.mjs',
    // Transcript writer: one JSONL line per record, exact byte accounting, per-line flush.
    'src/contract/transcript-writer.test.mjs',
    // Contract schema validator: every kind, plus the invalid-enum/missing-field matrix.
    'src/contract/validator.test.mjs',
    // Event bus: A-K + USER record kinds emit with locked field names.
    'src/events/events.test.mjs',
    // Secret redaction: registered values and bearer headers never reach output.
    'src/events/redaction.test.mjs',
    // Workstation config defaults (auto) and persistence, separate from repo agent prefs.
    'src/factory/workstation-config.test.mjs',
    // Loop classifier: 137 => OOM, dependency failures => install-retry (AC-8).
    'src/orchestration/loop/classifier.test.mjs',
    // Double-Ctrl+C graceful abort window (TUI-Q5=B), incl. re-press after the window.
    'src/orchestration/loop/graceful-exit.test.mjs',
    // AC-6 run orchestration: USER->started->F->I->K->J ordering and teardown on success.
    'src/orchestration/loop/loop-coordinator.test.mjs',
    // Worker hashport formula and port probing (binds ephemeral 127.0.0.1 sockets only).
    'src/orchestration/loop/preflight.test.mjs',
    // GAP-07 recovery: attempt N/M accounting and the attempt budget.
    'src/orchestration/loop/recovery.test.mjs',
    // Replay re-renders an identical event sequence; missing transcript exits 2.
    'src/orchestration/loop/replay.test.mjs',
    // `run` verb argv/flag resolution (GAP-14 arg-source, --task bounds).
    'src/orchestration/loop/run-verb.test.mjs',
    // Teardown registers serve processes, SIGTERM->SIGKILL, idempotent second call.
    'src/orchestration/loop/teardown.test.mjs',
    // Transcript parsing: NDJSON splitting, line-numbered rejects, kind discrimination.
    'src/orchestration/loop/transcript.test.mjs',
    // F.status vocabulary locked to interface-lock typed-status/v1 + wrapper mapping.
    'src/orchestration/loop/typed-status.test.mjs',
    // Workbench repo list/add dispatch through argv arrays (no shell interpolation).
    'src/orchestration/loop/workbench-dispatch.test.mjs',
    // Runner fallback answers: final reply retained across tool turns.
    'src/orchestration/runner.test.mjs',
    // Managed agent self-heal: stale non-managed agents replaced, healthy ones reused.
    'src/sandbox/test/agent-selfheal.test.mjs',
    // Persistent wrapper session framing (4-byte BE length) with an injected spawnFactory.
    'src/sandbox/test/persistent-wrapper-session.test.mjs',
    // Shell quoting + repo-relative path mapping for the read/list/search adapter.
    'src/sandbox/test/read-list-search-sandbox-adapter.test.mjs',
    // Sandbox evidence -> tool-result mapping (pass/fail/empty stdout).
    'src/sandbox/test/shell-sandbox-adapter.test.mjs',
    // Remote trigger stream reconstruction must not duplicate already-final artefacts.
    'src/tools/test/remote-trigger-stream.test.mjs',
    // TUI bus adapter: subscribes to cli-core EventBus topics, kind normalization.
    'src/tui/__tests__/bus-adapter.test.mjs',
    // Chunk throttling: first chunk immediate, later chunks merged in-window.
    'src/tui/__tests__/chunk-throttle.test.mjs',
    // Plain-template logfmt: byte-exact templates, zero ANSI.
    'src/tui/__tests__/logfmt.test.mjs',
    // Stream purity: human->stdout, contract->state file, stderr empty.
    'src/tui/__tests__/purity.test.mjs',
    // Render-mode routing (plain when flags set or no TTY) and follow-mode pausing.
    'src/tui/__tests__/router.test.mjs',
    // V1/V2 workbench view rendering: setup steps, badges, sandbox columns.
    'src/tui/__tests__/views.test.mjs',
    // Repo discovery: single- and multi-repo roots (binds an ephemeral loopback probe).
    'src/workbench/test/discover.test.mjs',
    // Discovery events drive the workbench-setup view.
    'src/workbench/test/discover-view.test.mjs',
    // Live tool events create/complete call rows without inflating agent CALLS.
    'src/workbench/test/live-tool-event.test.mjs',
    'test/test-display-payload-store.mjs',
    'test/test-rust-attachment-previews.mjs',
    'test/test-rust-interactions.mjs',
    'test/test-cli-update.mjs',
    'test/test-rust-approval.mjs',
    'test/test-rust-event-parity.mjs',
    'test/test-rust-usage.mjs',
    'test/test-display-sanitize.mjs',
    'test/test-resume-display-stability.mjs',
    'test/test-resume-folder-scope.mjs',
    'test/test-rust-tui-settings.mjs',
    'test/test-rust-tui-backpressure.mjs',
    'test/test-background-promotion.mjs',
    'test/test-backend-url.mjs',
    'test/test-auth-sessions.mjs',
    'test/test-auth-repl.mjs',
    'test/test-agent-history.mjs',
    'test/test-agent-registry-plugin-entry.mjs',
    'test/test-agent-trace.mjs',
    'test/test-sse-client.mjs',
    'test/test-tool-executor.mjs',
    'test/test-tool-error.mjs',
    'test/test-request-retry.mjs',
    'test/test-remember.mjs',
    'test/test-generate-image.mjs',
    'test/test-analyze-image.mjs',
    'test/test-project-artifacts.mjs',
    'test/test-work-scope.mjs',
    'test/test-kepler-contract.mjs',
    'test/test-index-freshness.mjs',
    'test/test-graph-index.mjs',
    'test/test-graph-viewer.mjs',
    'test/test-lint-resolver.mjs',
    'test/test-local-service.mjs',
    'test/test-workspace-voice.mjs',
    'test/test-workspace-file-tabs.mjs',
    'test/test-skills.mjs',
    'test/test-callback.mjs',
    'test/test-rate-limit-display.mjs',
    'test/test-preflight.mjs',
    'test/test-error-guidance.mjs',
    'test/test-plugin-composes.mjs',
    'test/test-plugin-registry-install.mjs',
    'test/test-plugin-state.mjs',
    'test/test-plugin-state-schema.mjs',
    'test/test-plugin-settings.mjs',
    'test/test-plugin-capability-graph.mjs',
    'test/test-plugin-runtime-loaders.mjs',
    'test/test-plugin-loader-categories.mjs',
    'test/test-plugin-agents-from.mjs',
    'test/test-plugin-client-advertising.mjs',
    'test/test-plugin-local-execution.mjs',
    'test/test-plugin-lifecycle.mjs',
    'test/pi-compat-smoke.mjs',
    'test/pi-scaffold-smoke.mjs',
    'test/pi-requirements-smoke.mjs',
    'test/test-formatter.mjs',
    'test/test-terminal-rendering.mjs',
    'test/test-transcript-sections.mjs',
    'test/test-code-cards.mjs',
    'test/test-startup-resume.mjs',
    'test/test-resume-mode.mjs',
    'test/test-resume-append.mjs',
    'test/test-design-system.mjs',
    'test/test-render-queue.mjs',
    'test/test-input-dock.mjs',
    'test/test-dock-lifecycle.mjs',
    'test/test-approval-layout.mjs',
    'test/test-live-steering-client.mjs',
    'test/test-slash-commands.mjs',
    'test/test-approval.mjs',
    'test/test-approval-log.mjs',
    'test/test-bahulam-contract.mjs',
    'test/test-session-manager.mjs',
    'test/test-session-core.mjs',
    'test/test-session-protocol.mjs',
    'test/test-protocol-cache-invariance.mjs',
    'test/test-safety.mjs',
    'test/test-jsonl-writer.mjs',
    'test/test-analytics.mjs',
    'test/test-stagnation.mjs',
    'test/test-attachments.mjs',
    'test/test-bm25.mjs',
    'test/test-output-filter.mjs',
    'test/test-risk-tier.mjs',
    'test/test-context-reduction.mjs',
    'test/test-mcp.mjs',
    'test/test-mcp-auth.mjs',
    'test/test-mcp-agent-discovery.mjs',
    'test/test-cli-info.mjs',
    'test/test-followup-promote.mjs',
    'test/test-followup-queue.mjs',
    'test/test-local-agent.mjs',
    'test/test-mode-selector.mjs',
    'test/test-repl-model-form.mjs',
    'test/test-usage-normalization.mjs',
    'test/test-checkpoints.mjs',
    'test/test-windows-slug.mjs',
    'test/test-connect-byok.mjs',
    'test/test-workbench-rust-screen.mjs',
    'test/test-agent-spec-compiler.mjs',
    'test/lab/broker.test.mjs',
    'test/lab/consumer.test.mjs',
    'test/lab/contract.test.mjs',
    'test/lab/fixture.test.mjs',
    'test/lab/transport.test.mjs',
    'test/lab/tui-cache.test.mjs',
    'test/lab/wiring.test.mjs',
];

// ── Integration tests ────────────────────────────────────────────────────────
// Spawn real processes, bind sockets, or test multi-process coordination.
// Require no external services but do require a working OS environment.
const INTEGRATION_TESTS = [
    'test/test-workbench-health.mjs',
    'test/test-managed-a2a.mjs',
    'test/test-index-storage.mjs',
    'test/test-workbench-review-a2a.mjs',
    'test/test-tui-capabilities.mjs', // requires the compiled Rust binary
    'test/test-followup-repl.mjs',
    'test/test-socket-server.mjs',
    'test/test-session-attach.mjs',
    'test/test-session-event-tap.mjs',
    'test/test-session-relay.mjs',
    'test/e2e-sse-flow.mjs',
    'test/e2e-tool-roundtrip.mjs',
    'test/orchestration-smoke.mjs',
    'test/test-compiled-a2a-worker.mjs',
];

// ── Coverage guard ───────────────────────────────────────────────────────────
// Any test file on disk that is not classified is an orphan. This is the guard
// that stops a suite from quietly falling out of the runner.
// It scans BOTH `test/` and `src/**`. Scoping it to `test/` only was the F18 defect:
// `src/**` suites were never enumerated, so an unregistered (or newly added) src suite
// silently never ran and no guard ever complained. Every one of the 43 src suites is now
// explicitly classified below, so this wider scan is clean — and a *new* src suite will
// fail the run until someone registers it or skips it with a stated reason.
const onDisk = readdirSync(path.join(root, 'test'))
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => `test/${name}`)
    .concat(
        collectMjs(path.join(root, 'test'))
            .filter((file) => {
                const rel = path.relative(path.join(root, 'test'), file).split(path.sep).join('/');
                return rel.includes('/') && rel.endsWith('.test.mjs');
            })
            .map((file) => path.relative(root, file).split(path.sep).join('/')),
    )
    .concat(
        collectMjs(path.join(root, 'src'))
            .filter((file) => file.endsWith('.test.mjs'))
            .map((file) => path.relative(root, file).split(path.sep).join('/')),
    )
    .sort();

const classified = new Set([...UNIT_TESTS, ...INTEGRATION_TESTS, ...SKIPPED.keys()]);
const orphans = onDisk.filter((file) => !classified.has(file));
// A registered suite is a ghost only when the path does not exist at all. This must
// use the filesystem rather than the `test/`-only listing above, otherwise every
// legitimate `src/**` registration is misreported as missing (the F18 defect).
const ghosts = [...classified].filter(
    (file) => !existsSync(path.join(root, file)),
);

const SKIPPED_LINES = onDisk.filter((file) => SKIPPED.has(file));

if (SKIPPED_LINES.length > 0) {
    console.log(`\n  Skipped ${SKIPPED_LINES.length} suite(s) — not silently, by name:`);
    for (const file of SKIPPED_LINES) console.log(`    - ${file}: ${SKIPPED.get(file)}`);
}

if (ghosts.length > 0) {
    console.error(`\n✗ Runner lists ${ghosts.length} file(s) that do not exist:\n`);
    for (const file of ghosts) console.error(`    ${file}`);
    process.exit(1);
}

if (orphans.length > 0) {
    console.error(`\n✗ ${orphans.length} test file(s) are in no list and would never run:\n`);
    for (const file of orphans) console.error(`    ${file}`);
    console.error('\n  Add each to UNIT_TESTS, INTEGRATION_TESTS, or SKIPPED (with a reason).\n');
    process.exit(1);
}

// Default (no flag) runs unit tests only — safe for all contributors.
// Integration tests require daemon modules and are opt-in.
const toRun = integrationOnly
    ? INTEGRATION_TESTS
    : runAll
        ? [...UNIT_TESTS, ...INTEGRATION_TESTS]
        : [...UNIT_TESTS];

// ── Syntax preflight ─────────────────────────────────────────────────────────
// A file that cannot parse is a silent production outage: dynamic import()
// throws at call time, so a whole feature disappears instead of failing loudly.
// Parse every source file before running any test.
function collectMjs(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) collectMjs(full, out);
        else if (entry.name.endsWith('.mjs')) out.push(full);
    }
    return out;
}

const syntaxFailures = [];
for (const file of collectMjs(path.join(root, 'src'))) {
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf-8' });
    if (check.status !== 0) syntaxFailures.push({ file, stderr: check.stderr || '' });
}

if (syntaxFailures.length > 0) {
    console.error(`\n✗ Syntax preflight failed for ${syntaxFailures.length} file(s):\n`);
    for (const { file, stderr } of syntaxFailures) {
        console.error(`  ${path.relative(root, file)}`);
        console.error(stderr.split('\n').slice(0, 3).map((l) => `    ${l}`).join('\n'));
    }
    process.exit(1);
}

let totalPassed = 0;
const failures = [];

for (const file of toRun) {
    const result = spawnSync(process.execPath, [path.join(root, file)], {
        env,
        stdio: 'inherit',
        cwd: root,
    });
    if (result.status !== 0) {
        failures.push({ file, status: result.status });
    } else {
        totalPassed++;
    }
}

// Name every failure. A count alone is how a broken suite stayed invisible.
if (failures.length > 0) {
    console.error(`\n  Failed suite(s):`);
    for (const { file, status } of failures) {
        console.error(`    ✗ ${file}${status === null ? ' (killed)' : ` (exit ${status})`}`);
    }
}

console.log(`\n${'─'.repeat(50)}`);
console.log(`  ${totalPassed} test files passed, ${failures.length} failed, ${SKIPPED_LINES.length} skipped`);

if (failures.length > 0) process.exit(1);
