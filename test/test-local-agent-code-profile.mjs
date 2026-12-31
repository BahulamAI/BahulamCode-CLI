import assert from 'node:assert/strict';
import { LocalAgent } from '../src/core/local-agent.mjs';
import {
    CODE_PROFILE_ID,
    CODE_READONLY_PROFILE_ID,
    CODE_PROFILE_TOOL_NAMES,
    resolveAgentTools,
} from '../src/core/code-profile.mjs';
import { createScopedToolExecutor } from '../src/terminal/agents.mjs';

// 1. Default unfiltered LocalAgent offers all shared Code tools (no specialist delegation).
const fullAgent = new LocalAgent({ model: 'test', toolExecutor: { listTools: () => [] }, cwd: process.cwd() });
const fullNames = fullAgent._buildToolDefs().map(t => t.name);
assert.equal(fullNames.length, CODE_PROFILE_TOOL_NAMES.length);
assert.ok(fullNames.includes('edit_file'));
assert.ok(fullNames.includes('MultiEdit'));
assert.ok(fullNames.includes('git_diff'));
assert.ok(fullNames.includes('TodoWrite'));
assert.ok(fullNames.includes('query_code_graph'));
assert.ok(!fullNames.includes('delegate'));
assert.ok(!fullNames.includes('explore'));

// 2. Profile-inheriting worker offers full shared Code profile + RemoteTrigger via extraToolSchemas.
const workerTools = resolveAgentTools({
    name: 'worker',
    profile: CODE_PROFILE_ID,
    access: 'read-write',
    tools: ['RemoteTrigger'],
});
const workerAgent = new LocalAgent({
    model: 'test',
    toolExecutor: { listTools: () => [] },
    cwd: process.cwd(),
    toolAllowlist: new Set(workerTools),
    extraToolSchemas: [{ name: 'RemoteTrigger', description: 'A2A', input_schema: { type: 'object', properties: {} } }],
});
const workerNames = workerAgent._buildToolDefs().map(t => t.name);
assert.ok(workerNames.includes('MultiEdit'));
assert.ok(workerNames.includes('git_status'));
assert.ok(workerNames.includes('RemoteTrigger'));

// 3. Strict allowlist invariant preserved: read_file alone does NOT offer read_files.
const strictAgent = new LocalAgent({
    model: 'test',
    toolExecutor: { listTools: () => [] },
    cwd: process.cwd(),
    toolAllowlist: new Set(['read_file']),
});
assert.deepEqual(strictAgent._buildToolDefs().map(t => t.name), ['read_file']);

// 4. Scoped executor enforces code-default, code-read-only, and strict compiled allowlists.
const baseExecutor = {
    execute: async (name) => ({ success: true, output: `ok:${name}` }),
    listMcpToolSchemas: () => [],
};
const rwScoped = createScopedToolExecutor(baseExecutor, {
    name: 'worker',
    profile: CODE_PROFILE_ID,
    access: 'read-write',
    tools: ['RemoteTrigger'],
});
assert.equal((await rwScoped.execute('MultiEdit', {})).success, true);
assert.equal((await rwScoped.execute('git_diff', {})).success, true);
assert.equal((await rwScoped.execute('RemoteTrigger', {})).success, true);
assert.equal((await rwScoped.execute('delegate', {})).success, false);

const roScoped = createScopedToolExecutor(baseExecutor, {
    name: 'repo-explorer',
    profile: CODE_READONLY_PROFILE_ID,
    access: 'read-only',
    tools: [],
});
assert.equal((await roScoped.execute('query_code_graph', {})).success, true);
assert.equal((await roScoped.execute('edit_file', {})).success, false);
assert.equal((await roScoped.execute('shell', {})).success, false);

const compiledScoped = createScopedToolExecutor(baseExecutor, {
    name: 'db-reviewer',
    profile: CODE_PROFILE_ID,
    _compiled: true,
    tools: ['plugin.postgres.describe'],
});
assert.equal((await compiledScoped.execute('plugin.postgres.describe', {})).success, true);
assert.equal((await compiledScoped.execute('read_file', {})).success, false);
assert.equal((await compiledScoped.execute('shell', {})).success, false);

console.log(`LocalAgent shared Code profile integration test passed (${fullNames.length} tools).`);
