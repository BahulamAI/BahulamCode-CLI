import fs from 'node:fs';
import path from 'node:path';
import { bahulamHome } from '../core/paths.mjs';

export const WORKSTATION_CONFIG_SCHEMA = 'bahulam.workstation/v1';
export const SANDBOX_MODES = Object.freeze(['auto', 'existing', 'compose', 'disabled']);

export function defaultWorkstationConfig({ env = process.env } = {}) {
    const port = Number.parseInt(String(env.BAHULAM_OPENSANDBOX_PORT ?? '8090'), 10);
    return {
        schema: WORKSTATION_CONFIG_SCHEMA,
        control_plane: {
            enabled: true,
            url: env.BAHULAM_CONTROL_PLANE_URL || 'http://127.0.0.1:8165',
        },
        sandbox: {
            mode: 'auto',
            host: '127.0.0.1',
            port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 8090,
            compose_dir: null,
            build_context: null,
        },
    };
}

export function workstationConfigPath({ home = bahulamHome() } = {}) {
    return path.join(home, 'factory', 'workstation.json');
}

export function readWorkstationConfig({ filePath = workstationConfigPath(), env = process.env } = {}) {
    const defaults = defaultWorkstationConfig({ env });
    let saved = {};
    if (fs.existsSync(filePath)) {
        try {
            saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        } catch (error) {
            throw new Error(`Invalid Workbench settings at ${filePath}: ${error.message}`);
        }
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
            throw new Error(`Invalid Workbench settings at ${filePath}: expected a JSON object.`);
        }
    }
    const sandbox = { ...defaults.sandbox, ...(saved.sandbox || {}) };
    const controlPlane = { ...defaults.control_plane, ...(saved.control_plane || {}) };
    if (env.BAHULAM_CONTROL_PLANE_URL) controlPlane.url = env.BAHULAM_CONTROL_PLANE_URL;
    if (env.BAHULAM_OPENSANDBOX_PORT) sandbox.port = defaults.sandbox.port;
    if (env.BAHULAM_OPENSANDBOX_BUILD_CONTEXT) sandbox.build_context = env.BAHULAM_OPENSANDBOX_BUILD_CONTEXT;
    validateSandboxSettings(sandbox, filePath);
    return { ...saved, schema: WORKSTATION_CONFIG_SCHEMA, control_plane: controlPlane, sandbox };
}

export function writeWorkstationConfig(config, { filePath = workstationConfigPath(), dryRun = false } = {}) {
    validateSandboxSettings(config.sandbox || {}, filePath);
    const normalized = { ...config, schema: WORKSTATION_CONFIG_SCHEMA };
    if (!dryRun) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        const tempPath = `${filePath}.tmp-${process.pid}`;
        fs.writeFileSync(tempPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(tempPath, filePath);
    }
    return normalized;
}

function validateSandboxSettings(sandbox, filePath) {
    if (!SANDBOX_MODES.includes(sandbox.mode)) {
        throw new Error(`Invalid sandbox.mode in ${filePath}; expected one of: ${SANDBOX_MODES.join(', ')}.`);
    }
    if (!Number.isInteger(sandbox.port) || sandbox.port < 1 || sandbox.port > 65535) {
        throw new Error(`Invalid sandbox.port in ${filePath}; expected a TCP port from 1 to 65535.`);
    }
    if (sandbox.host !== '127.0.0.1' && sandbox.host !== 'localhost') {
        throw new Error(`Invalid sandbox.host in ${filePath}; local Workbench sandbox endpoints must use loopback.`);
    }
    for (const key of ['compose_dir', 'build_context']) {
        if (sandbox[key] !== null && typeof sandbox[key] !== 'string') {
            throw new Error(`Invalid sandbox.${key} in ${filePath}; expected a path string or null.`);
        }
    }
}
