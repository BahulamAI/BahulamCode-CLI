import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createManagedDispatch, issueManagedWork } from './control-plane-client.mjs';

/**
 * AC-13 (CLI half): Managed mode must CONSUME the server-issued identity.
 *
 * The previous version of this file asserted that the CLI sent its own
 * `run_id`/`task_id`/`attempt_id` (`assert.match(body.task_id, /^[0-9a-f-]{36}$/)`
 * against client-minted UUIDs). That encoded the defect: a client-chosen task/attempt
 * identity can collide, can be reused across attempts, and cannot be trusted to
 * describe work the server actually accepted. These tests now assert the opposite —
 * the client sends WORK and the server's identity is what comes back.
 */

function withHome(t) {
    return fs.mkdtemp(path.join(os.tmpdir(), 'bahulam-cp-dispatch-')).then((home) => {
        t.after(() => fs.rm(home, { recursive: true, force: true }));
        return home;
    });
}

function withEnv(t, home) {
    const keys = ['BAHULAM_HOME', 'BAHULAM_CONTROL_PLANE_URL', 'B0_TOKEN'];
    const oldEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const oldFetch = globalThis.fetch;
    process.env.BAHULAM_HOME = home;
    process.env.BAHULAM_CONTROL_PLANE_URL = 'http://127.0.0.1:8165';
    process.env.B0_TOKEN = 'test-token';
    t.after(() => {
        globalThis.fetch = oldFetch;
        for (const [key, value] of Object.entries(oldEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
}

test('managed dispatch CONSUMES the server-issued task/attempt/dispatch identity', async (t) => {
    const home = await withHome(t);
    withEnv(t, home);
    const issued = {
        run_id: randomUUID(),
        task_id: randomUUID(),
        attempt_id: randomUUID(),
        dispatch_id: randomUUID(),
        dispatch_ref: randomUUID(),
    };
    let request;
    globalThis.fetch = async (url, options) => {
        request = { url: String(url), options };
        return new Response(JSON.stringify(issued), {
            status: 201, headers: { 'Content-Type': 'application/json' },
        });
    };

    const instruction = 'Inspect the README and summarize its purpose.';
    const runId = randomUUID();
    const identity = await createManagedDispatch({
        agentId: 'orchestrator', instruction, workerId: 'repo-123', runId,
    });

    // The CLIENT returns the SERVER's identifiers, not its own.
    assert.equal(identity.dispatchRef, issued.dispatch_ref);
    assert.equal(identity.taskId, issued.task_id);
    assert.equal(identity.attemptId, issued.attempt_id);
    assert.equal(identity.dispatchId, issued.dispatch_id);

    // It called the issuing route, not the demo dispatch helper.
    assert.equal(request.url, `http://127.0.0.1:8165/v1/runs/${runId}/work`);
    assert.equal(request.options.method, 'POST');
    assert.equal(request.options.headers.Authorization, 'Bearer test-token');

    const body = JSON.parse(request.options.body);
    // The ONLY identifier the client may choose is the run it is working on.
    assert.equal(body.run_id, runId);
    // No client-minted work identity is transmitted at all.
    for (const forbidden of ['task_id', 'attempt_id', 'dispatch_id', 'dispatch_ref']) {
        assert.equal(body[forbidden], undefined, `client must not send ${forbidden}`);
    }
    assert.equal(body.instruction_digest, createHash('sha256').update(instruction).digest('hex'));
    assert.ok(!JSON.stringify(body).includes(instruction));
});

test('managed dispatch refuses to mint a run id on the caller\'s behalf', async () => {
    // Neither an existing runId nor a workbenchId: there is no legitimate way to
    // proceed, because the run id must come from the Control Plane.
    await assert.rejects(
        createManagedDispatch({ agentId: 'orchestrator', instruction: 'hello' }),
        /never minted locally/,
    );
});

test('managed dispatch OPENS the run on the server when no runId is supplied', async (t) => {
    const home = await withHome(t);
    withEnv(t, home);
    const issuedRun = randomUUID();
    const issued = {
        run_id: issuedRun, task_id: randomUUID(), attempt_id: randomUUID(),
        dispatch_id: randomUUID(), dispatch_ref: randomUUID(),
    };
    const calls = [];
    globalThis.fetch = async (url, options) => {
        calls.push({ url: String(url), body: JSON.parse(options.body) });
        if (String(url).endsWith('/v1/managed/runs')) {
            return new Response(JSON.stringify({
                run_id: issuedRun, workbench_id: randomUUID(), state: 'running',
                deadline_at: new Date().toISOString(),
            }), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(issued), {
            status: 201, headers: { 'Content-Type': 'application/json' },
        });
    };

    const workbenchId = randomUUID();
    const identity = await createManagedDispatch({
        agentId: 'orchestrator',
        instruction: 'Inspect the README.',
        workbenchId,
        budgetTokens: 1000,
    });

    // Two calls: open the run, then issue the work against it.
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith('/v1/managed/runs'));
    assert.equal(calls[0].body.workbench_id, workbenchId);
    assert.equal(calls[0].body.run_id, undefined, 'the client must not name the run');
    assert.equal(calls[0].body.budget_tokens, 1000);

    // The work call addresses the SERVER-issued run.
    assert.ok(calls[1].url.endsWith(`/v1/runs/${issuedRun}/work`));
    assert.equal(calls[1].body.run_id, issuedRun);
    assert.equal(identity.runId, issuedRun);
    assert.equal(identity.taskId, issued.task_id);
});

test('issueManagedWork never invents a work identity', async (t) => {
    const home = await withHome(t);
    withEnv(t, home);
    const issued = {
        run_id: randomUUID(), task_id: randomUUID(), attempt_id: randomUUID(),
        dispatch_id: randomUUID(), dispatch_ref: randomUUID(),
    };
    let body;
    globalThis.fetch = async (_url, options) => {
        body = JSON.parse(options.body);
        return new Response(JSON.stringify(issued), {
            status: 201, headers: { 'Content-Type': 'application/json' },
        });
    };

    const runId = randomUUID();
    const identity = await issueManagedWork({
        runId,
        agentId: 'orchestrator',
        agentDefinitionId: 'def-1',
        definitionVersion: 2,
        definitionHash: 'a'.repeat(64),
        cardHash: 'b'.repeat(64),
        workflowDefinitionId: 'workbench-task',
        workflowVersion: 1,
        payloadSha256: 'c'.repeat(64),
        instructionDigest: 'd'.repeat(64),
    });

    // `issueManagedWork` is the WIRE layer, so it returns the server's snake_case body
    // unchanged; `createManagedDispatch` is what maps it to camelCase.
    assert.equal(identity.task_id, issued.task_id);
    assert.equal(identity.attempt_id, issued.attempt_id);
    assert.equal(body.agent_definition_id, 'def-1');
    assert.equal(body.definition_version, 2);
    assert.equal(body.task_id, undefined);
    assert.equal(body.attempt_id, undefined);
});

test('managed dispatch rejects an invalid Control Plane receipt', async (t) => {
    const home = await withHome(t);
    withEnv(t, home);
    globalThis.fetch = async () => new Response('{}', {
        status: 201, headers: { 'Content-Type': 'application/json' },
    });
    await assert.rejects(
        createManagedDispatch({
            agentId: 'orchestrator', instruction: 'hello', runId: randomUUID(),
        }),
        /invalid dispatch receipt/,
    );
});
