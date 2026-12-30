/**
 * AC-15 — `--temporal` must be honest (plan.md:284).
 *
 * The flag previously ran `docker compose --profile temporal up -d ...` with stderr
 * inherited. Against a Compose file that defines no `temporal` profile that produces
 * either a RAW docker error (reads as "the tool is broken") or, worse, a zero exit that
 * started nothing (SILENT SUCCESS). Both are covered here.
 *
 * Two behaviours, both asserted:
 *   A. the typed refusal, naming the missing profile and every missing service; and
 *   B. the clean start, when the profile genuinely exists.
 *
 * The refusal is decided BEFORE any process is spawned, which is why the fakes below
 * record whether `docker compose` was invoked at all — "fails cleanly" is measured, not
 * inferred from a code path.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
    TEMPORAL_PROFILE,
    TEMPORAL_SERVICES,
    TemporalUnavailableError,
    inspectTemporalSupport,
    startTemporal,
} from './compose.mjs';

function writeCompose(yamlText) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac15-'));
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), yamlText);
    return dir;
}

/**
 * Stands in for a deployment Compose file that declares no `temporal` profile.
 *
 * The suite must not read a checkout from the host: an absolute workspace path
 * does not exist on a CI runner, so the assertion would throw instead of
 * measuring the refusal it exists for. The fixture is built in a temp directory
 * and removed by each caller's `finally`.
 */
function writeComposeWithoutTemporal() {
    return writeCompose(`services:
  opensandbox:
    image: example/opensandbox
  workstation:
    image: example/workstation
    profiles: ["workstation"]
`);
}

const servicesBlock = (names, profile = TEMPORAL_PROFILE) => `services:
${names.map((name) => `  ${name}:\n    image: example/${name}\n    profiles: ["${profile}"]`).join('\n')}
`;

test('AC-15: every required Temporal service is named in one place', () => {
    // The profile and the service list must not drift: a partial list would "start"
    // successfully while leaving the stack unusable.
    assert.equal(TEMPORAL_PROFILE, 'temporal');
    assert.deepEqual(TEMPORAL_SERVICES, ['temporal', 'temporal-ui', 'temporal-admin-tools']);
});

test('AC-15: a deployment Compose file with NO temporal profile is reported unavailable', () => {
    // This is the premise the typed error exists for. If the deployment ever adopts
    // Temporal, this test tells us so and the refusal path becomes dead code here.
    const dir = writeComposeWithoutTemporal();
    try {
        const support = inspectTemporalSupport(path.join(dir, 'docker-compose.yml'));
        assert.equal(support.available, false, 'fixture compose unexpectedly provides Temporal');
        assert.equal(support.hasProfile, false);
        assert.deepEqual(support.missingServices, [...TEMPORAL_SERVICES]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('AC-15: --temporal refuses with a TYPED error and never spawns docker', () => {
    let dockerInvoked = false;
    const dir = writeComposeWithoutTemporal();
    try {
        assert.throws(
            () => startTemporal(dir, { runner: () => { dockerInvoked = true; } }),
            (error) => {
                // Typed, so a caller can branch on it rather than matching message text.
                assert.equal(error.name, 'TemporalUnavailableError');
                assert.equal(error.code, 'temporal_unavailable');
                assert.ok(error instanceof TemporalUnavailableError);
                // Names the missing profile and every missing service (actionable).
                assert.equal(error.missingProfile, true);
                assert.deepEqual(error.missingServices, [...TEMPORAL_SERVICES]);
                assert.match(error.message, /"temporal" profile/);
                for (const service of TEMPORAL_SERVICES) {
                    assert.ok(error.message.includes(service), `message must name ${service}`);
                }
                // Names the file and tells the operator what to do.
                assert.ok(error.message.includes('docker-compose.yml'));
                assert.match(error.message, /drop --temporal/);
                // No raw docker surface.
                assert.doesNotMatch(error.message, /docker: |permission denied|Cannot connect to the Docker daemon/i);
                return true;
            },
        );
        // The refusal happened before the spawn: no half-started stack is possible.
        assert.equal(dockerInvoked, false, 'docker compose must not be invoked when refusing');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('AC-15: startTemporal STARTS cleanly when the profile and services exist', () => {
    const dir = writeCompose(servicesBlock(TEMPORAL_SERVICES));
    try {
        const calls = [];
        const result = startTemporal(dir, { runner: (cwd, args) => { calls.push({ cwd, args }); } });

        assert.equal(calls.length, 1, 'exactly one compose invocation');
        assert.deepEqual(calls[0].args, [
            '--profile', TEMPORAL_PROFILE, 'up', '-d', ...TEMPORAL_SERVICES,
        ]);
        assert.deepEqual(result.services, [...TEMPORAL_SERVICES]);
        assert.equal(path.resolve(calls[0].cwd), path.resolve(dir));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('AC-15: a profile that exists but misses a service is still refused, naming it', () => {
    // Partial adoption is the dangerous middle ground: a bare `up` would start a subset
    // and exit 0. The refusal must name only the services actually missing.
    const dir = writeCompose(servicesBlock(['temporal']));
    try {
        let dockerInvoked = false;
        assert.throws(
            () => startTemporal(dir, { runner: () => { dockerInvoked = true; } }),
            (error) => {
                assert.equal(error.code, 'temporal_unavailable');
                assert.equal(error.missingProfile, false, 'the profile IS declared');
                assert.deepEqual(error.missingServices, ['temporal-ui', 'temporal-admin-tools']);
                assert.match(error.message, /profile exists but does not define/);
                return true;
            },
        );
        assert.equal(dockerInvoked, false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('AC-15: a missing Compose file is a typed refusal, not an fs error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac15-missing-'));
    try {
        assert.throws(
            () => startTemporal(dir, { runner: () => {} }),
            (error) => {
                assert.equal(error.code, 'temporal_unavailable');
                assert.match(error.message, /could not be found/);
                return true;
            },
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('AC-15: inspectTemporalSupport reports declared profiles (diagnosis, not assertion)', () => {
    // The operator-facing diagnosis must show what the file DOES declare, so "no
    // temporal profile" is verifiable rather than a claim.
    const dir = writeCompose(`services:
  temporal:
    image: example/temporal
    profiles: ["temporal"]
  other:
    image: example/other
    profiles: ["workstation"]
`);
    try {
        const support = inspectTemporalSupport(path.join(dir, 'docker-compose.yml'));
        assert.deepEqual(support.declaredProfiles, ['temporal', 'workstation']);
        assert.equal(support.hasProfile, true);
        assert.deepEqual(support.missingServices, ['temporal-ui', 'temporal-admin-tools']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
