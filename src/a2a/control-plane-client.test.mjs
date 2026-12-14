import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createManagedDispatch } from './control-plane-client.mjs';

test('managed task dispatch creates an authenticated Control Plane permit bound to the instruction', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bahulam-cp-dispatch-'));
    const oldEnv = Object.fromEntries(['BAHULAM_HOME', 'BAHULAM_CONTROL_PLANE_URL', 'B0_TOKEN']
        .map(key => [key, process.env[key]]));
    const oldFetch = globalThis.fetch;
    const dispatchRef = randomUUID();
    let request;
    try {
        process.env.BAHULAM_HOME = home;
        process.env.BAHULAM_CONTROL_PLANE_URL = 'http://127.0.0.1:8165';
        process.env.B0_TOKEN = 'test-token';
        globalThis.fetch = async (url, options) => {
            request = { url: String(url), options };
            return new Response(JSON.stringify({ dispatch_ref: dispatchRef }), {
                status: 201,
                headers: { 'Content-Type': 'application/json' },
            });
        };

        const instruction = 'Inspect the README and summarize its purpose.';
        const result = await createManagedDispatch({
            agentId: 'orchestrator', instruction, workerId: 'repo-123',
        });

        assert.equal(result, dispatchRef);
        assert.equal(request.url, 'http://127.0.0.1:8165/v1/agent-runtime/dispatches');
        assert.equal(request.options.method, 'POST');
        assert.equal(request.options.headers.Authorization, 'Bearer test-token');
        const body = JSON.parse(request.options.body);
        assert.match(body.run_id, /^[0-9a-f-]{36}$/);
        assert.match(body.task_id, /^[0-9a-f-]{36}$/);
        assert.match(body.attempt_id, /^[0-9a-f-]{36}$/);
        assert.equal(body.agent_id, 'orchestrator');
        assert.equal(body.worker_id, 'repo-123');
        assert.equal(body.instruction_digest, createHash('sha256').update(instruction).digest('hex'));
        assert.equal(body.operation, null);
        assert.ok(!JSON.stringify(body).includes(instruction));
    } finally {
        globalThis.fetch = oldFetch;
        for (const [key, value] of Object.entries(oldEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await fs.rm(home, { recursive: true, force: true });
    }
});

test('managed task dispatch rejects an invalid Control Plane receipt', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bahulam-cp-dispatch-invalid-'));
    const oldEnv = Object.fromEntries(['BAHULAM_HOME', 'BAHULAM_CONTROL_PLANE_URL', 'B0_TOKEN']
        .map(key => [key, process.env[key]]));
    const oldFetch = globalThis.fetch;
    try {
        process.env.BAHULAM_HOME = home;
        process.env.BAHULAM_CONTROL_PLANE_URL = 'http://127.0.0.1:8165';
        process.env.B0_TOKEN = 'test-token';
        globalThis.fetch = async () => new Response('{}', {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
        });
        await assert.rejects(
            createManagedDispatch({ agentId: 'orchestrator', instruction: 'hello' }),
            /invalid dispatch receipt/,
        );
    } finally {
        globalThis.fetch = oldFetch;
        for (const [key, value] of Object.entries(oldEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await fs.rm(home, { recursive: true, force: true });
    }
});
