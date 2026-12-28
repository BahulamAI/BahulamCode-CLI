import assert from 'node:assert/strict';
import test from 'node:test';
import { compileAgentDefinitions } from '../src/agents/agent-spec-compiler.mjs';

const definition = ({
    id = 'project.greeter', name = 'My Greeter', alias = 'greeter',
    tool = 'plugin.hello-world.hello', instructions = './prompts/greeter.md',
} = {}) => [
    'apiVersion: agents.bahulam.ai/v1',
    'kind: Agent',
    'metadata:',
    '  id: ' + id,
    '  version: 1',
    '  name: ' + name,
    '  aliases: [' + alias + ']',
    'spec:',
    '  role: specialist',
    '  instructions: ' + instructions,
    '  model: { policy: platform-default, route: platform }',
    '  skills: [{ id: greeting.reply, name: Greeting }]',
    '  tools:',
    '    allow: [' + tool + ']',
    '  execution: { kind: a2a, root: ., access: read-only }',
    '  limits: { max_turns: 3, timeout_seconds: 30 }',
].join('\n');

const provider = {
    id: 'plugin.hello-world.hello',
    provider: { id: 'hello-world', version: '1.2.0' },
    implementation: 'tools/hello.mjs',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    permissions: [],
    enabled: true,
    allowed: true,
};

function compile({
    sources = [{ filename: 'greeter.yaml', yaml: definition() }],
    tools = [provider], prompt = 'Call hello and return the greeting.\n',
} = {}) {
    return compileAgentDefinitions({
        sources, scope: { kind: 'project', id: 'example-root' },
        catalog: { version: 'fixture-catalog-v1', tools },
        instructions: new Map([['prompts/greeter.md', prompt]]),
    });
}

test('compiled AgentSpec is byte-identical regardless of source order, YAML key order or line endings', () => {
    const a = { filename: 'greeter.yaml', yaml: definition() };
    const b = { filename: 'second.yaml', yaml: definition({ id: 'project.second', alias: 'second' }) };
    const expected = compile({ sources: [a, b] });
    const reordered = {
        ...a,
        yaml: ('kind: Agent\napiVersion: agents.bahulam.ai/v1\n' + a.yaml.split('\n').slice(2).join('\n')).replace(/\n/g, '\r\n'),
    };
    const unrelated = { ...provider, id: 'builtin.read_file', provider: { id: 'builtin', version: '1.0.0' } };
    assert.deepEqual(compile({ sources: [b, reordered], tools: [unrelated, provider],
        prompt: 'Call hello and return the greeting.\r\n' }), expected);
    const spec = JSON.parse(expected[0].json);
    assert.equal(spec.metadata.id, 'project.greeter');
    assert.equal(spec.definitionHash, expected[0].definitionHash);
    assert.match(spec.source.hash, /^[a-f0-9]{64}$/);
    assert.equal(spec.skills[0].id, 'greeting.reply');
    assert.deepEqual(spec.tools.allow, [provider.id]);
    assert.deepEqual(spec.tools.bindings[0].provider, provider.provider);
    assert.match(spec.tools.bindings[0].schemaHash, /^[a-f0-9]{64}$/);
    assert.equal(spec.prompt, 'Call hello and return the greeting.\n');
});

test('a changed prompt, provider version or tool schema changes the definition hash', () => {
    const original = compile()[0];
    const changedPrompt = compile({ prompt: 'Use an updated greeting.' })[0];
    const changedProvider = compile({ tools: [{ ...provider, provider: { ...provider.provider, version: '1.2.1' } }] })[0];
    const changedSchema = compile({ tools: [{ ...provider, inputSchema: { type: 'object', additionalProperties: false } }] })[0];
    for (const changed of [changedPrompt, changedProvider, changedSchema]) {
        assert.notEqual(changed.definitionHash, original.definitionHash);
    }
    assert.notEqual(JSON.parse(changedPrompt.json).source.hash, JSON.parse(original.json).source.hash);
    assert.equal(JSON.parse(changedProvider.json).source.hash, JSON.parse(original.json).source.hash);
});

test('duplicate identities and aliases fail in stable source order', () => {
    const first = { filename: 'a.yaml', yaml: definition() };
    const samePath = { filename: './a.yaml', yaml: definition({ id: 'project.alternate', alias: 'alternate' }) };
    assert.throws(() => compile({ sources: [samePath, first] }), /Duplicate agent source path: a.yaml/);
    for (const yaml of [definition(), definition({ id: 'project.second' }), definition({ id: 'project.second', alias: 'project.greeter' })]) {
        const second = { filename: 'z.yaml', yaml };
        for (const sources of [[first, second], [second, first]]) {
            assert.throws(() => compile({ sources }), /Duplicate agent identity .* in a.yaml and z.yaml/);
        }
    }
});

test('missing, ambiguous, disabled and denied providers fail before emitting any specs', () => {
    for (const [tools, problem] of [
        [[], /no registered provider/],
        [[provider, { ...provider }], /ambiguous providers/],
        [[{ ...provider, enabled: false }], /disabled or denied/],
        [[{ ...provider, allowed: false }], /disabled or denied/],
        [[{ ...provider, provider: { ...provider.provider, version: '' } }], /provider metadata/],
    ]) {
        assert.throws(() => compile({ tools }), problem);
    }
});

test('rejects malformed YAML, unknown fields, unqualified tools and escaping paths', () => {
    const from = yaml => compile({ sources: [{ filename: 'greeter.yaml', yaml }] });
    assert.throws(() => from(definition() + '\n  model: {}'), /greeter.yaml:.*duplicated mapping key/);
    assert.throws(() => from(definition() + '\n  gatewayToken: example'), /greeter.yaml:.*gatewayToken/);
    assert.throws(() => from(definition({ tool: 'hello' })), /greeter.yaml:.*tools\/allow/);
    assert.throws(() => from(definition({ instructions: '../outside.md' })), /escapes its scope/);
    assert.throws(() => from(definition({ instructions: 'C:\\outside.md' })), /scope-relative/);
    assert.throws(() => from(definition({ instructions: './missing.md' })), /Missing instructions/);
    assert.throws(() => from(definition().replace('root: .', 'root: ../outside')), /escapes its scope/);
});
