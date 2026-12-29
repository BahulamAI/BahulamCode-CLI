import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ClientFactory, ClientFactoryOptions } from '@a2a-js/sdk/client';
import { Message, Role } from '@a2a-js/sdk';
import { dump, load } from 'js-yaml';
import { startWorkspace } from './start-workspace.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compilePluginAgent, loadCompiledAgent } from '../../src/agents/agent-spec-local.mjs';
import { prepareTable, restoreTable, verifyRun } from './tools/migration.mjs';

test('workspace starts scoped A2A migration, verification and documentation agents', async t => {
    const container = process.env.BAHULAM_MIGRATION_TEST_CONTAINER;
    if (container) assert.match(container, /^bahulam-migration-fixture-[0-9a-f]{8}$/u);
    const docker = (...args) => promisify(execFile)('docker', args, { timeout: 30_000, windowsHide: true });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bahulam-table-migration-'));
    const original = { ...process.env };
    t.after(async () => {
        for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
        Object.assign(process.env, original);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const pluginName = 'postgres-supabase-migration';
    const plugin = path.join(root, 'plugins', pluginName);
    await fs.cp(fileURLToPath(new URL('.', import.meta.url)), plugin, { recursive: true });
    await fs.writeFile(path.join(plugin, 'tools', 'prepare.mjs'), `
        import fs from 'node:fs/promises';
        import { execFile } from 'node:child_process';
        import { promisify } from 'node:util';
        import { prepareTable } from './migration.mjs';
        export async function call(args) {
            const receipt = await prepareTable(args, async (command, argv) => {
                const container = process.env.BAHULAM_MIGRATION_TEST_CONTAINER;
                let archive = 'fixture archive from the A2A worker';
                if (container) {
                    if (!/^bahulam-migration-fixture-[0-9a-f]{8}$/.test(container) || args.table !== 'public.fixture') {
                        throw new Error('Expected a disposable migration fixture container and public.fixture.');
                    }
                    ({ stdout: archive } = await promisify(execFile)('docker', [
                        'exec', container, command, '--username', 'postgres', '--dbname', 'fixture_source',
                        ...argv.slice(0, -2),
                    ], { encoding: 'buffer', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }));
                }
                await fs.writeFile(argv.at(-1), archive);
            });
            return { success: true, output: JSON.stringify(receipt) };
        }
    `);
    if (container) {
        await fs.writeFile(path.join(plugin, 'tools', 'restore.mjs'), `
            import { execFile } from 'node:child_process';
            import { promisify } from 'node:util';
            import { restoreTable } from './migration.mjs';
            const docker = (...args) => promisify(execFile)('docker', args, { timeout: 30_000, windowsHide: true });
            export async function call(args) {
                try {
                    const result = await restoreTable(args, async (command, argv) => {
                        const target = process.env.BAHULAM_MIGRATION_TEST_CONTAINER;
                        const archive = '/tmp/bahulam-' + args.runId + '.dump';
                        await docker('cp', argv.at(-1), target + ':' + archive);
                        await docker('exec', target, command, '--username', 'postgres',
                            ...argv.slice(0, -1), archive);
                    });
                    return { success: true, output: JSON.stringify(result) };
                } catch (error) {
                    return { success: false, output: error.message };
                }
            }
        `);
    }
    if (container) {
        await fs.writeFile(path.join(plugin, 'tools', 'verify.mjs'), `
            import { execFile } from 'node:child_process';
            import { promisify } from 'node:util';
            import { verifyRun } from './migration.mjs';
            export async function call(args) {
                const result = await verifyRun(args, async (argv, env) => {
                    if (!['fixture_source', 'fixture_target'].includes(env.PGDATABASE)) {
                        throw new Error('Verification is limited to the fixture databases.');
                    }
                    const { stdout } = await promisify(execFile)('docker', [
                        'exec', '-e', 'PGOPTIONS=' + env.PGOPTIONS, process.env.BAHULAM_MIGRATION_TEST_CONTAINER,
                        'psql', '-U', 'postgres', '-d', env.PGDATABASE, ...argv,
                    ], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 30_000, windowsHide: true });
                    return stdout;
                });
                return { success: result.matched, output: JSON.stringify(result) };
            }
        `);
    }
    process.env.BAHULAM_HOME = root;
    process.env.BAHULAM_MIGRATION_RUNS = path.join(root, 'runs');
    process.env.BAHULAM_MIGRATION_TABLES = 'public.fixture';
    process.env.BAHULAM_MIGRATION_SOURCE_URL = 'postgresql://reader@127.0.0.1:5541/source?sslmode=disable';
    process.env.BAHULAM_MIGRATION_TARGET_URL = 'postgresql://writer@127.0.0.1:5542/target?sslmode=disable';
    delete process.env.BAHULAM_MIGRATION_APPROVED_ARCHIVE;

    const prepare = async (agent, tools) => {
        const approvedIds = tools.map(tool => 'plugin.' + pluginName + '.' + tool);
        const compiled = await compilePluginAgent({ pluginName, agentFile: 'agents/' + agent + '.yaml', approvedIds });
        return { ...await loadCompiledAgent({ artifact: compiled.artifact, approvedIds }), compiled, approvedIds };
    };
    const migrator = await prepare('table-migrator', ['prepare_table', 'restore_table']);
    const verifier = await prepare('migration-verifier', ['verify_run']);
    const writer = await prepare('doc-writer', ['write_summary']);
    assert.equal((await verifier.executor.execute('plugin__postgres-supabase-migration__restore_table', {})).success, false);
    const tool = name => 'plugin__' + pluginName + '__' + name;
    assert.equal((await writer.executor.execute(tool('restore_table'), {})).success, false);
    assert.equal((await migrator.executor.execute(tool('write_summary'), {})).success, false);
    await assert.rejects(prepareTable({ table: 'public.other' }), /allowlist/);

    const prepared = await prepareTable({ table: 'public.fixture' }, async (command, args, env) => {
        assert.equal(command, 'pg_dump');
        assert.equal(env.PGDATABASE, 'source');
        assert.ok(args.includes('public.fixture'));
        await fs.writeFile(args.at(-1), 'fixture archive');
    });
    const args = { runId: prepared.runId };
    const denied = await migrator.executor.execute(tool('restore_table'), args);
    assert.equal(denied.success, false);
    assert.match(denied.output, /has not approved/);
    process.env.BAHULAM_MIGRATION_APPROVED_ARCHIVE = prepared.runId + ':' + prepared.archiveHash;
    let restores = 0;
    const restored = await restoreTable(args, async (command, argv, env) => {
        assert.equal(command, 'pg_restore');
        assert.equal(env.PGDATABASE, 'target');
        assert.ok(argv.includes('--single-transaction'));
        assert.ok(!argv.includes('--clean'));
        restores++;
    });
    assert.equal(restored.status, 'restored');
    await restoreTable(args, () => assert.fail('Already restored archives should not run twice'));
    assert.equal(restores, 1);
    const mismatch = await verifyRun(args, async (_argv, env) => env.PGDATABASE + '\n');
    assert.equal(mismatch.matched, false);
    assert.equal(mismatch.sourceRows, mismatch.targetRows);
    const summary = await writer.executor.execute(tool('write_summary'), args);
    assert.equal(summary.success, true, summary.output);
    const { report } = JSON.parse(summary.output);
    const mismatchReport = await fs.readFile(report, 'utf8');
    assert.match(mismatchReport, /restore-completed/);
    assert.match(mismatchReport, /verification-mismatch/);

    const gateway = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const { messages } = JSON.parse(body);
        const last = messages.at(-1);
        const task = last.role === 'user' ? last.content : '';
        const [toolName, toolArgs] = task === 'Prepare the fixture' ? ['prepare_table', { table: 'public.fixture' }]
            : task === 'Restore without approval' ? ['restore_table', args]
                : task.startsWith('Restore ') ? ['restore_table', { runId: task.slice('Restore '.length) }]
                    : task.startsWith('Verify ') ? ['verify_run', { runId: task.slice('Verify '.length) }]
                        : ['write_summary', { runId: task.replace('Summarize ', '') }];
        const message = last.role === 'tool' ? { content: last.content } : { tool_calls: [{
            id: 'fixture-call', type: 'function', function: { name: tool(toolName), arguments: JSON.stringify(toolArgs) },
        }] };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message, finish_reason: last.role === 'tool' ? 'stop' : 'tool_calls' }] }));
    });
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => gateway.close(resolve)));
    process.env.BAHULAM_GATEWAY_URL = 'http://127.0.0.1:' + gateway.address().port + '/v1';
    process.env.BAHULAM_GATEWAY_TOKEN = 'fixture-gateway-token';
    delete process.env.BAHULAM_MIGRATION_APPROVED_ARCHIVE;
    const config = load(await fs.readFile(new URL('./workspace.yaml', import.meta.url), 'utf8'));
    const reservations = [];
    for (const worker of config.agents) {
        const reservation = createServer();
        await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
        reservations.push(reservation);
        worker.port = reservation.address().port;
    }
    await Promise.all(reservations.map(server => new Promise(resolve => server.close(resolve))));
    const configFile = path.join(root, 'workspace.yaml');
    await fs.writeFile(configFile, dump(config));
    const workspace = await startWorkspace(configFile, () => {});
    try {
        assert.deepEqual(workspace.workers.map(worker => worker.id), config.agents.map(agent => agent.id));
        async function send(worker, instruction) {
            const client = await new ClientFactory(ClientFactoryOptions.default)
                .createFromUrl(worker.url, '/.well-known/agent-card.json');
            const result = [];
            for await (const event of client.sendMessageStream({
                message: Message.fromJSON({ messageId: randomUUID(), role: Role.ROLE_USER, parts: [{ text: instruction }], metadata: {} }),
            })) {
                if (event.payload?.$case === 'artifactUpdate') {
                    result.push(...event.payload.value.artifact.parts.map(part => part.content?.value));
                }
            }
            return result.join('\n');
        }
        const [migrationWorker, verificationWorker, docWorker] = workspace.workers;
        assert.match(await send(migrationWorker, 'Restore without approval'), /has not approved/);
        const output = await send(migrationWorker, 'Prepare the fixture');
        const runId = /"runId":"([a-f0-9-]+)"/u.exec(output)?.[1];
        assert.ok(runId, output);
        assert.notEqual(runId, prepared.runId);
        const runDirectory = path.join(process.env.BAHULAM_MIGRATION_RUNS, runId);
        if (container) {
            const archive = await fs.readFile(path.join(runDirectory, 'table.dump'));
            assert.equal(archive.subarray(0, 5).toString(), 'PGDMP');
            const approvalHash = /"archiveHash":"([0-9a-f]{64})"/u.exec(output)?.[1];
            assert.ok(approvalHash, output);
            const query = sql => docker('exec', container, 'psql', '--no-psqlrc', '-U', 'postgres',
                '-d', 'fixture_target', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql);
            assert.equal((await query("select to_regclass('public.fixture') is null")).stdout.trim(), 't');
            assert.match(await send(migrationWorker, 'Restore ' + runId), /has not approved/);
            assert.equal((await query("select to_regclass('public.fixture') is null")).stdout.trim(), 't');

            process.env.BAHULAM_MIGRATION_TARGET_URL = 'postgresql://postgres@127.0.0.1/fixture_target?sslmode=disable';
            process.env.BAHULAM_MIGRATION_APPROVED_ARCHIVE = runId + ':' + approvalHash;
            const result = await send(migrationWorker, 'Restore ' + runId);
            assert.match(result, /"status":"restored"/);
            assert.ok(result.includes(runId), result);
            const rows = JSON.parse((await query('select json_agg(f order by id) from public.fixture f')).stdout);
            assert.deepEqual(rows, [{ id: 1, label: 'alpha' }, { id: 2, label: null }]);
            process.env.BAHULAM_MIGRATION_SOURCE_URL = 'postgresql://postgres@127.0.0.1/fixture_source?sslmode=disable';
            const verification = await send(verificationWorker, 'Verify ' + runId);
            assert.match(verification, /"matched":true/);
            assert.match(verification, /"sourceRows":2,"targetRows":2/);
            assert.ok(verification.includes(runId), verification);
            t.diagnostic('Verified destination rows in fixture_target: ' + JSON.stringify(rows));
        }

        const report = path.join(runDirectory, 'summary.md');
        assert.match(await send(docWorker, 'Summarize ' + runId), /summary[.]md/);
        const written = await fs.readFile(report, 'utf8');
        assert.ok(written.includes(runId));
        assert.match(written, /prepared/);
        if (container) {
            assert.match(written, /restore-completed/);
            assert.match(written, /Rows match yes/);
            assert.match(written, /verified/);
            const exportDirectory = process.env.BAHULAM_MIGRATION_TEST_REPORT_DIR;
            if (exportDirectory) {
                assert.ok(path.isAbsolute(exportDirectory), 'Report output directory must be absolute.');
                await fs.mkdir(exportDirectory, { recursive: true });
                const savedRun = path.join(exportDirectory, runId);
                await fs.mkdir(savedRun);
                const receipt = JSON.parse(await fs.readFile(path.join(runDirectory, 'restore-completed.json'), 'utf8'));
                await fs.copyFile(report, path.join(savedRun, 'summary.md'));
                await fs.copyFile(path.join(runDirectory, 'verification.json'), path.join(savedRun, 'verification.json'));
                await fs.writeFile(path.join(savedRun, 'run.json'), JSON.stringify({
                    runId, database: 'fixture_target', container, ...receipt,
                }, null, 2) + '\n', { flag: 'wx' });
                t.diagnostic('Saved summary and receipt: ' + savedRun);
            }
            t.diagnostic('Run ID handed to doc-writer: ' + runId);
            t.diagnostic(written);
        } else {
            assert.doesNotMatch(written, /restore-completed/);
        }
    } finally { await workspace.close(); }
});
