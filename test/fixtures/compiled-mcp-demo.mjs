import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export async function startDemoMcp(port = 0) {
    const calls = [];
    const server = createServer(async (req, res) => {
        if (req.url !== '/mcp' || req.method !== 'POST') { res.writeHead(405).end(); return; }
        const mcp = new Server({ name: 'compiled-mcp-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        mcp.setRequestHandler(ListToolsRequestSchema, () => ({
            tools: ['hello', 'other'].map(name => ({ name, description: 'Return a fixture greeting',
                inputSchema: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string' } } },
                annotations: { readOnlyHint: true, destructiveHint: false } })),
        }));
        mcp.setRequestHandler(CallToolRequestSchema, ({ params }) => {
            calls.push(params.name);
            return { content: [{ type: 'text', text: 'MCP hello, ' + params.arguments.name + '!' }] };
        });
        res.on('close', () => { void mcp.close(); });
        try { await mcp.connect(transport); await transport.handleRequest(req, res); }
        catch { if (!res.headersSent) res.writeHead(500).end(); }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
    });
    return { server, calls, url: 'http://127.0.0.1:' + server.address().port + '/mcp' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const fixture = await startDemoMcp(Number(process.argv[2] ?? 8841));
    console.log(fixture.url);
}
