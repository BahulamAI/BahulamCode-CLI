import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readWorkstationConfig, writeWorkstationConfig, workstationConfigPath } from './workstation-config.mjs';

test('workstation config defaults to auto and is stored separately from repo agent profiles', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-workstation-'));
    const configPath = workstationConfigPath({ home });
    const config = readWorkstationConfig({ filePath: configPath, env: {} });
    assert.equal(config.sandbox.mode, 'auto');
    assert.equal(config.sandbox.host, '127.0.0.1');
    assert.equal(config.sandbox.port, 8090);
    assert.equal(configPath, path.join(home, 'factory', 'workstation.json'));
});

test('workstation config persists flexible sandbox modes and path settings', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-workstation-'));
    const configPath = workstationConfigPath({ home });
    const initial = readWorkstationConfig({ filePath: configPath, env: {} });
    const saved = writeWorkstationConfig({
        ...initial,
        sandbox: { ...initial.sandbox, mode: 'compose', port: 8180, compose_dir: '/tmp/deployment', build_context: '/tmp/opensandbox' },
    }, { filePath: configPath });
    assert.equal(saved.sandbox.mode, 'compose');
    const reloaded = readWorkstationConfig({ filePath: configPath, env: {} });
    assert.deepEqual(reloaded.sandbox, saved.sandbox);
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    }
});

test('environment overrides workstation sandbox settings for one run', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-workstation-'));
    const configPath = workstationConfigPath({ home });
    const saved = readWorkstationConfig({ filePath: configPath, env: {} });
    writeWorkstationConfig({ ...saved, sandbox: { ...saved.sandbox, port: 8090, build_context: null } }, { filePath: configPath });
    const effective = readWorkstationConfig({
        filePath: configPath,
        env: { BAHULAM_OPENSANDBOX_PORT: '8190', BAHULAM_OPENSANDBOX_BUILD_CONTEXT: '/tmp/pinned' },
    });
    assert.equal(effective.sandbox.port, 8190);
    assert.equal(effective.sandbox.build_context, '/tmp/pinned');
});

test('invalid sandbox modes and non-loopback hosts fail closed', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-workstation-'));
    const configPath = workstationConfigPath({ home });
    assert.throws(() => writeWorkstationConfig({ sandbox: { mode: 'remote', host: 'example.com', port: 8090 } }, { filePath: configPath }), /sandbox.mode/);
    assert.throws(() => writeWorkstationConfig({ sandbox: { mode: 'auto', host: 'example.com', port: 8090 } }, { filePath: configPath }), /loopback/);
});
