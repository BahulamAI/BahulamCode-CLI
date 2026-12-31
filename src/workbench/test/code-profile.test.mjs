import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    CODE_PROFILE_ID,
    CODE_READONLY_PROFILE_ID,
    CODE_PROFILE_TOOL_SCHEMAS,
    CODE_PROFILE_TOOL_NAMES,
    READONLY_CODE_TOOL_NAMES,
    resolveAgentTools,
} from '../../core/code-profile.mjs';
import { parseAgentDefinition } from '../../agents/parser.mjs';
import { agentToSpec } from '../../agents/scaffold.mjs';
import { runSetup } from '../../factory/setup.mjs';

test('CODE_PROFILE_TOOL_SCHEMAS has unique valid schemas, excludes specialist delegation, and matches tool-executor handlers', () => {
    const names = CODE_PROFILE_TOOL_SCHEMAS.map(s => s.name);
    assert.equal(new Set(names).size, names.length, 'tool schema names must be unique');
    assert.ok(names.length >= 40, `expected full shared Code tool set, got ${names.length}`);

    for (const expected of [
        'read_file', 'read_files', 'write_file', 'write_project', 'edit_file', 'MultiEdit', 'NotebookEdit',
        'search_code', 'search_project_context', 'query_code_graph', 'get_project_overview', 'analyze_code',
        'LSP', 'git_status', 'git_diff', 'shell', 'run_tests', 'validate_file', 'validate_build', 'lint_check',
        'TodoWrite', 'remember', 'WebFetch', 'WebSearch', 'EnterWorktree', 'ExitWorktree', 'job_output', 'job_kill',
        'skill_view', 'skills_list', 'analyze_image', 'generate_image', 'read_attachment', 'ReadMcpResource', 'ask_user',
    ]) {
        assert.ok(names.includes(expected), `missing expected shared Code tool: ${expected}`);
    }

    for (const excluded of ['delegate', 'explore', 'plan', 'debug', 'refactor', 'verify']) {
        assert.ok(!names.includes(excluded), `specialist delegation tool should be excluded: ${excluded}`);
    }

    for (const schema of CODE_PROFILE_TOOL_SCHEMAS) {
        assert.equal(typeof schema.name, 'string');
        assert.equal(schema.input_schema?.type, 'object', `invalid input_schema on ${schema.name}`);
    }

    // Verify every schema name is implemented in tool-executor.mjs toolMap.
    const executorSrc = fs.readFileSync(new URL('../../core/tool-executor.mjs', import.meta.url), 'utf8');
    for (const name of names) {
        const pattern = new RegExp(`^\\s+(?:['"]?${name}['"]?)\\s*:\\s*(?:async\\s*)?\\(`, 'm');
        assert.match(executorSrc, pattern, `tool-executor.mjs is missing handler for ${name}`);
    }
});

test('resolveAgentTools expands code-default and code-read-only while preserving strict custom/plugin allowlists', () => {
    const worker = resolveAgentTools({
        name: 'worker',
        profile: CODE_PROFILE_ID,
        access: 'read-write',
        tools: ['RemoteTrigger'],
    });
    assert.ok(worker.includes('edit_file'));
    assert.ok(worker.includes('MultiEdit'));
    assert.ok(worker.includes('query_code_graph'));
    assert.ok(worker.includes('git_diff'));
    assert.ok(worker.includes('RemoteTrigger'));
    assert.equal(worker.length, CODE_PROFILE_TOOL_NAMES.length + 1);

    // Read-only access narrows code-default and blocks mutating tools.
    const roWorker = resolveAgentTools({
        name: 'ro-worker',
        profile: CODE_PROFILE_ID,
        access: 'read-only',
        tools: ['shell', 'write_file', 'RemoteTrigger'],
    });
    assert.ok(roWorker.includes('read_file'));
    assert.ok(roWorker.includes('query_code_graph'));
    assert.ok(roWorker.includes('RemoteTrigger'));
    assert.ok(!roWorker.includes('shell'));
    assert.ok(!roWorker.includes('write_file'));
    assert.ok(!roWorker.includes('edit_file'));

    // tools_deny subtracts tools cleanly.
    const denied = resolveAgentTools({
        name: 'no-web',
        profile: CODE_PROFILE_ID,
        tools_deny: ['WebFetch', 'websearch'],
        tools: [],
    });
    assert.ok(!denied.includes('WebFetch'));
    assert.ok(!denied.includes('WebSearch'));

    // Legacy explicit worker without profile stays exact.
    const legacy = resolveAgentTools({
        name: 'worker',
        tools: ['read_file', 'search_code', 'RemoteTrigger'],
    });
    assert.deepEqual(legacy, ['read_file', 'search_code', 'RemoteTrigger']);

    // Compiled AgentSpec worker and plugin worker NEVER expand a profile.
    const compiled = resolveAgentTools({
        name: 'db-reviewer',
        profile: CODE_PROFILE_ID,
        _compiled: true,
        tools: ['plugin.postgres.describe'],
    });
    assert.deepEqual(compiled, ['plugin.postgres.describe']);

    const pluginAgent = resolveAgentTools({
        slug: 'plugin:postgres/reviewer',
        profile: CODE_PROFILE_ID,
        tools: ['plugin.postgres.describe'],
    });
    assert.deepEqual(pluginAgent, ['plugin.postgres.describe']);
});

test('runSetup generates profile-inheriting worker.json and repo-explorer.json that parse and resolve cleanly', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-code-profile-'));
    const tmpHome = path.join(tmpRoot, 'home');
    const tmpRepo = path.join(tmpRoot, 'repo');
    fs.mkdirSync(tmpRepo, { recursive: true });
    const prevHome = process.env.BAHULAM_HOME;
    process.env.BAHULAM_HOME = tmpHome;
    try {
        await runSetup({ cwd: tmpRepo, mode: 'local' });

        const workerJson = fs.readFileSync(path.join(tmpRepo, '.bahulam', 'agents', 'worker.json'), 'utf8');
        const worker = agentToSpec(parseAgentDefinition(workerJson, '.json'));
        assert.equal(worker.profile, CODE_PROFILE_ID);
        assert.equal(worker.access, 'read-write');
        assert.deepEqual(worker.tools, ['RemoteTrigger']);
        const resolvedWorkerTools = resolveAgentTools(worker);
        assert.ok(resolvedWorkerTools.includes('edit_file'));
        assert.ok(resolvedWorkerTools.includes('MultiEdit'));
        assert.ok(resolvedWorkerTools.includes('git_status'));
        assert.ok(resolvedWorkerTools.includes('RemoteTrigger'));

        const explorerJson = fs.readFileSync(path.join(tmpRepo, '.bahulam', 'agents', 'repo-explorer.json'), 'utf8');
        const explorer = agentToSpec(parseAgentDefinition(explorerJson, '.json'));
        assert.equal(explorer.profile, CODE_READONLY_PROFILE_ID);
        assert.equal(explorer.access, 'read-only');
        const resolvedExplorerTools = resolveAgentTools(explorer);
        assert.deepEqual(resolvedExplorerTools, [...READONLY_CODE_TOOL_NAMES]);
        assert.ok(!resolvedExplorerTools.includes('shell'));
        assert.ok(!resolvedExplorerTools.includes('edit_file'));
    } finally {
        if (prevHome === undefined) delete process.env.BAHULAM_HOME;
        else process.env.BAHULAM_HOME = prevHome;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});
