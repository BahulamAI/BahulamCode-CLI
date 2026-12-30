import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import Ajv from 'ajv';
import { JSON_SCHEMA, load } from 'js-yaml';
import { compilePluginAgent } from '../../src/agents/agent-spec-local.mjs';
import { runA2AServer } from '../../src/a2a/serve.mjs';

const HOST = '127.0.0.1';
const validator = new Ajv({ allErrors: true });
const schema = validator.compile({
    type: 'object', additionalProperties: false, required: ['apiVersion', 'kind', 'plugin', 'agents'],
    properties: {
        apiVersion: { const: 'bahulam.local-a2a-workspace/v1' },
        kind: { const: 'Workspace' },
        plugin: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,63}$' },
        agents: { type: 'array', minItems: 1, items: {
            type: 'object', additionalProperties: false, required: ['id', 'source', 'port', 'approveTools'],
            properties: {
                id: { type: 'string', minLength: 1 },
                source: { type: 'string', pattern: '^agents/[a-z0-9_-]+[.]ya?ml$' },
                port: { type: 'integer', minimum: 1024, maximum: 65535 },
                approveTools: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' } },
            },
        } },
    },
});

export async function readWorkspace(filename) {
    const config = load(await fs.readFile(filename, 'utf8'), { schema: JSON_SCHEMA });
    if (!schema(config)) throw new Error('Invalid A2A workspace: ' + validator.errorsText(schema.errors));
    for (const key of ['id', 'port']) {
        if (new Set(config.agents.map(agent => agent[key])).size !== config.agents.length) {
            throw new Error('Duplicate A2A workspace agent ' + key + '.');
        }
    }

    return config;
}

export async function startWorkspace(filename, emit = console.log) {
    const config = await readWorkspace(filename);
    const candidates = [];
    for (const agent of config.agents) {
        const { artifact, agentId } = await compilePluginAgent({
            pluginName: config.plugin, agentFile: agent.source, approvedIds: agent.approveTools,
        });
        if (agentId !== agent.id) throw new Error('Workspace agent ID does not match the compiled definition: ' + agent.id);
        candidates.push({ ...agent, artifact });
    }
    const workers = [];
    const close = () => Promise.all(workers.map(({ server }) => new Promise(resolve => server.close(resolve))));
    try {
        for (const { id, port, artifact, approveTools } of candidates) {
            const server = await runA2AServer({ host: HOST, port, agentSpec: artifact, approvedTools: approveTools, emit });
            workers.push({ id, url: 'http://' + HOST + ':' + port, server });
        }
        return { workers, close };
    } catch (error) {
        await close();
        throw error;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const filename = process.argv[2] || new URL('./workspace.yaml', import.meta.url);
        const { workers } = await startWorkspace(filename);
        console.log('Workspace ready with ' + workers.length + ' A2A workers.');
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
