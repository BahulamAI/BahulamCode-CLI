import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
    resolveOpensandboxBuildContext, verifyAndMergeCompose, loadCompose, OPENSANDBOX_BUILD_CONTEXT_ENV,
} from '../../factory/compose.mjs';

function makePinnedCheckout() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-os-'));
    fs.mkdirSync(path.join(dir, 'docker'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docker', 'Dockerfile.server'), 'FROM scratch\n');
    execFileSync('git', ['-C', dir, 'init', '-q']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.invalid']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'test']);
    execFileSync('git', ['-C', dir, 'add', '.']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'pinned checkout']);
    const ref = execFileSync('git', ['-C', dir, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
    return { dir, ref };
}

function makeComposeDir({ withService = false, context = '../Bahulam-OpenSandbox' } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-dir-'));
    const serviceBlock = withService ? `  opensandbox:
    build:
      context: ${context}
      dockerfile: docker/Dockerfile.server
    profiles: [workstation]
    ports: ["127.0.0.1:8090:8080"]
    volumes:
      - ./config/opensandbox/server.toml:/etc/opensandbox/server.toml:ro

` : '';
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:
${serviceBlock}  app:
    image: busybox
    profiles: [platform]
volumes:
  data: {}
`);
    return dir;
}

test('resolveOpensandboxBuildContext resolves an explicit pinned-ref checkout and records its ref', () => {
    const { dir, ref } = makePinnedCheckout();
    const pin = resolveOpensandboxBuildContext({ env: { [OPENSANDBOX_BUILD_CONTEXT_ENV]: dir } });
    assert.equal(pin.contextPath, dir);
    assert.equal(pin.ref, ref);
    assert.match(pin.ref, /^[0-9a-f]{40}$/);
    assert.equal(pin.source, OPENSANDBOX_BUILD_CONTEXT_ENV);
    assert.ok(pin.recordedAt);
});

test('resolveOpensandboxBuildContext discovers and validates the checkout from Compose by default', () => {
    const { dir, ref } = makePinnedCheckout();
    const composeDir = makeComposeDir({ withService: true, context: dir });
    const pin = resolveOpensandboxBuildContext({ env: {}, composeDir });
    assert.equal(pin.contextPath, dir);
    assert.equal(pin.ref, ref);
    assert.equal(pin.source, 'compose-file');
});

test('resolveOpensandboxBuildContext explains when neither an override nor Compose is available', () => {
    assert.throws(() => resolveOpensandboxBuildContext({ env: {} }), /No OpenSandbox server is running and no deployment Compose file was found/);
    const bogus = fs.mkdtempSync(path.join(os.tmpdir(), 'not-git-'));
    fs.writeFileSync(path.join(bogus, 'file.txt'), 'x');
    assert.throws(() => resolveOpensandboxBuildContext({ env: { [OPENSANDBOX_BUILD_CONTEXT_ENV]: bogus } }), /missing docker\/Dockerfile\.server|not a git checkout/);
});

test('verifyAndMergeCompose injects the pinned context on first merge (dry-run writes nothing)', () => {
    const { dir, ref } = makePinnedCheckout();
    const composeDir = makeComposeDir();
    const composePath = path.join(composeDir, 'docker-compose.yml');
    const before = fs.readFileSync(composePath, 'utf8');
    const result = verifyAndMergeCompose({ composeDir, dryRun: true, buildContext: { contextPath: dir, ref, source: 'test' } });
    assert.equal(result.changed, true);
    assert.deepEqual(result.workstationServices, ['opensandbox']);
    assert.equal(result.buildContext.ref, ref);
    const after = fs.readFileSync(composePath, 'utf8');
    assert.equal(before, after, 'dry-run must not write');
    const merged = verifyAndMergeCompose({ composeDir, dryRun: false, buildContext: { contextPath: dir, ref, source: 'test' } });
    const written = fs.readFileSync(composePath, 'utf8');
    assert.ok(written.includes(`context: "${dir}"`));
    assert.ok(!written.includes('context: ../Bahulam-OpenSandbox'));
    assert.equal(merged.buildContext.contextPath, dir);
});

test('verifyAndMergeCompose refuses a pre-existing unpinned relative context (C6)', () => {
    const composeDir = makeComposeDir({ withService: true, context: '../Bahulam-OpenSandbox' });
    assert.throws(() => verifyAndMergeCompose({ composeDir, dryRun: true }), /not a valid checkout|not a git checkout|pinned/);
});

test('verifyAndMergeCompose permits other profiled services while only starting OpenSandbox', () => {
    const { dir } = makePinnedCheckout();
    const composeDir = makeComposeDir({ withService: true, context: dir });
    const composePath = path.join(composeDir, 'docker-compose.yml');
    const original = fs.readFileSync(composePath, 'utf8');
    fs.writeFileSync(composePath, original.replace('\nvolumes:\n', '\n  bahulam-control-plane:\n    image: busybox\n    profiles: [workstation]\nvolumes:\n'));
    const result = verifyAndMergeCompose({ composeDir, dryRun: true });
    assert.deepEqual(result.workstationServices, ['opensandbox']);
});

test('verifyAndMergeCompose tolerates a compose with no top-level `volumes:` section (AC-2)', () => {
    const { dir, ref } = makePinnedCheckout();
    const composeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-no-vol-'));
    const composePath = path.join(composeDir, 'docker-compose.yml');
    // OpenSandbox POC shape: a `name:` field + services, but NO top-level `volumes:`.
    fs.writeFileSync(composePath, `name: bahulam-opensandbox
services:
  sandbox-server:
    image: busybox
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
`);
    const result = verifyAndMergeCompose({ composeDir, dryRun: false, buildContext: { contextPath: dir, ref, source: 'test' } });
    assert.equal(result.changed, true);
    assert.deepEqual(result.workstationServices, ['opensandbox']);
    const written = fs.readFileSync(composePath, 'utf8');
    assert.ok(written.includes('opensandbox:'));
    assert.ok(written.includes(`context: "${dir}"`));
    const doc = loadCompose(composePath);
    assert.ok(doc.services.opensandbox, 'opensandbox service must be injected');
    assert.ok(doc.services.opensandbox.profiles.includes('workstation'));
});
