import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bahulamHome } from '../core/paths.mjs';
import { resolveToolBinding } from './agent-spec-compiler.mjs';

const LIMIT = 64 * 1024;
const TIMEOUT = 5000;
const hash = value => createHash('sha256').update(value).digest('hex');

function scopedPath(root, filename) {
    const relative = path.relative(root, filename);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('File is outside the compiled repository root');
    }
    if (relative.split(path.sep).some(segment => ['.git', '.bahulam', '.env'].includes(segment.toLowerCase())
        || segment.toLowerCase().startsWith('.env.'))) {
        throw new Error('Path is excluded from compiled repository reads');
    }
    return filename;
}

async function readRepoFile(root, name) {
    if (path.isAbsolute(name) || /[:\0]/u.test(name)) throw new Error('Expected a relative repository path');
    const requested = scopedPath(root, path.resolve(root, name));
    const filename = scopedPath(root, await fs.realpath(requested));
    if (!(await fs.stat(filename)).isFile()) throw new Error('Expected a regular file');
    const file = await fs.open(filename, 'r');
    try {
        if (!(await file.stat()).isFile()) throw new Error('Expected a regular file');
        const buffer = Buffer.alloc(LIMIT + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > LIMIT) throw new Error('File exceeds the compiled read limit');
        const content = buffer.subarray(0, bytesRead);
        if (content.includes(0)) throw new Error('Expected a text file');
        return { success: true, output: new TextDecoder('utf-8', { fatal: true }).decode(content) };
    } finally { await file.close(); }
}

async function createRepoFile(root, { path: name, content }) {
    if (path.isAbsolute(name) || /[:\0]/u.test(name)) throw new Error('Expected a relative repository path');
    if (Buffer.byteLength(content) > LIMIT || content.includes('\0')) throw new Error('Expected bounded UTF-8 text');
    if (process.platform === 'win32' && name.split(/[\\/]/u).some(segment =>
        /[ .]$/u.test(segment) && !['.', '..'].includes(segment)
        || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(segment))) {
        throw new Error('Unsupported Windows path component in compiled write');
    }
    const requested = scopedPath(root, path.resolve(root, name));
    const directory = await fs.realpath(path.dirname(requested));
    // The repository root itself is a valid parent, but never a write target.
    const target = scopedPath(root, path.join(directory, path.basename(requested)));
    await fs.writeFile(target, content, { flag: 'wx', mode: 0o600 });
    return { success: true, output: 'Created ' + path.relative(root, target).split(path.sep).join('/') };
}

async function withMcp({ url, tokenEnv }, fn) {
    const token = tokenEnv && process.env[tokenEnv];
    if (tokenEnv && (!token || !/^[!-~]+$/u.test(token))) {
        throw new Error('Approved MCP credential reference is unset or invalid: ' + tokenEnv);
    }
    const client = new Client({ name: 'bahulam-compiled-tools', version: '1' });
    const transport = new StreamableHTTPClientTransport(url, {
        fetch: (input, options) => {
            const destination = new URL(input instanceof Request ? input.url : input);
            if (destination.href !== url.href) throw new Error('MCP request left its approved endpoint');
            const headers = new Headers(options?.headers || (input instanceof Request ? input.headers : undefined));
            if (token) headers.set('Authorization', 'Bearer ' + token);
            return fetch(input, { ...options, headers, redirect: 'error' });
        },
    });
    try {
        await client.connect(transport, { timeout: TIMEOUT });
        return await fn(client);
    } finally { await client.close(); }
}

function mcpConfig(config, serverId, toolName) {
    const server = Object.hasOwn(config, serverId) ? config[serverId] : null;
    if (!server || !Array.isArray(server.tools) || !server.tools.includes(toolName)) {
        throw new Error('No operator-approved compiled MCP endpoint for ' + serverId + '.' + toolName);
    }
    const url = new URL(server.url);
    const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
    const local = loopback && url.protocol === 'http:' && url.port && server.tokenEnv === undefined;
    const remote = !loopback && url.protocol === 'https:' && /^[A-Z_][A-Z0-9_]*$/u.test(server.tokenEnv || '');
    if ((!local && !remote) || url.username || url.password || url.search || url.hash
        || typeof server.name !== 'string' || !server.name) {
        throw new Error('Compiled MCP requires named loopback HTTP or HTTPS with an operator-configured tokenEnv reference');
    }
    return { url, name: server.name, tokenEnv: server.tokenEnv };
}

async function mcpEntry(client, endpoint, id, serverId, toolName) {
    const identity = client.getServerVersion();
    if (identity?.name !== endpoint.name || !identity.version) throw new Error('Compiled MCP server identity mismatch for ' + id);
    const listed = await client.listTools(undefined, { timeout: TIMEOUT });
    const matches = listed.tools.filter(tool => tool.name === toolName);
    if (listed.nextCursor || matches.length !== 1) throw new Error('Expected one unambiguous MCP tool in a complete catalog: ' + id);
    const [tool] = matches;
    if (tool.annotations?.readOnlyHint !== true || tool.annotations?.destructiveHint !== false) {
        throw new Error('Compiled MCP permits only tools declared read-only and non-destructive: ' + id);
    }
    return { entry: { id, provider: { id: serverId, version: identity.version }, implementation: 'mcp/' + serverId + '/' + toolName,
        implementationHash: hash(JSON.stringify([endpoint.url.href, endpoint.name, ...(endpoint.tokenEnv ? [endpoint.tokenEnv] : [])])), inputSchema: tool.inputSchema,
        permissions: [endpoint.tokenEnv ? 'mcp:authenticated-https' : 'mcp:loopback', 'mcp:read-only'], enabled: true, allowed: true },
        description: tool.description || '' };
}

/** Local provider adapters. Only operator-approved requested IDs are resolved. */
export async function localToolProviders(approvedIds, cwd) {
    const tools = [];
    const handlers = new Map();
    const mcpIds = approvedIds.filter(id => id.startsWith('mcp.'));
    if (approvedIds.includes('builtin.read_file')) {
        const root = await fs.realpath(cwd);
        const id = 'builtin.read_file';
        tools.push({ id, provider: { id: 'builtin', version: '1' }, implementation: 'compiled/read_file',
            implementationHash: hash(await fs.readFile(new URL(import.meta.url))),
            inputSchema: { type: 'object', required: ['path'], additionalProperties: false,
                properties: { path: { type: 'string', minLength: 1 } } },
            permissions: ['repo:read'], enabled: true, allowed: true });
        handlers.set(id, { tool: { description: 'Read a text file relative to the assigned repository.' },
            execute: args => readRepoFile(root, args.path) });
    }
    if (approvedIds.includes('builtin.write_file')) {
        const root = await fs.realpath(cwd);
        const id = 'builtin.write_file';
        tools.push({ id, provider: { id: 'builtin', version: '1' }, implementation: 'compiled/write_file',
            implementationHash: hash(await fs.readFile(new URL(import.meta.url))),
            inputSchema: { type: 'object', required: ['path', 'content'], additionalProperties: false,
                properties: { path: { type: 'string', minLength: 1 }, content: { type: 'string', maxLength: LIMIT } } },
            permissions: ['repo:create-file'], enabled: true, allowed: true });
        handlers.set(id, { tool: { description: 'Create a new text file inside the assigned repository. Existing files are preserved.' },
            execute: args => createRepoFile(root, args) });
    }
    if (!mcpIds.length) return { tools, handlers };
    const settings = JSON.parse(await fs.readFile(path.join(bahulamHome(), 'factory', 'compiled-mcp.json'), 'utf8'));
    for (const id of mcpIds) {
        const [, serverId, name] = id.split('.');
        const endpoint = mcpConfig(settings.servers || {}, serverId, name);
        const { entry, description } = await withMcp(endpoint, client => mcpEntry(client, endpoint, id, serverId, name));
        tools.push(entry);
        handlers.set(id, { tool: { description }, execute: (args, pin) => withMcp(endpoint, async client => {
            const live = (await mcpEntry(client, endpoint, id, serverId, name)).entry;
            const binding = resolveToolBinding(id, [live]);
            if (binding.provider.version !== pin.provider.version || binding.schemaHash !== pin.schemaHash
                || binding.implementationHash !== pin.implementationHash) throw new Error('MCP tool differs from compiled binding: ' + id);
            const result = await client.callTool({ name, arguments: args }, undefined, { timeout: TIMEOUT });
            const output = JSON.stringify(result.content);
            if (Buffer.byteLength(output) > LIMIT) throw new Error('MCP result exceeded the compiled output limit');
            return { success: result.isError !== true, output, _mcp_server: serverId };
        }) });
    }
    return { tools, handlers };
}
