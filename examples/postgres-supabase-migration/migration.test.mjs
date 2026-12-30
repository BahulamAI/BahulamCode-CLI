import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { completeMigration } from './complete-migration.mjs';
import { sendTask } from './send.mjs';
import { dump, load } from 'js-yaml';
import { startWorkspace } from './start-workspace.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stagePlugins } from './stage-plugins.mjs';
import { installFromLocal } from '../../src/commands/plugin-manage.mjs';
import { preflightPlugin } from '../../src/plugins/preflight.mjs';
import { compilePluginAgent, loadCompiledAgent } from '../../src/agents/agent-spec-local.mjs';
import { createFixtureTable, describeTable, prepareTable, restoreTable, verifyRun } from './tools/migration.mjs';

test('workspace inspects before export and completes approved runs with verification and documentation', async t => {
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
    const staged = path.join(root, 'packages');
    await stagePlugins(staged);
    process.env.BAHULAM_HOME = root;
    for (const name of ['postgres', 'supabase', pluginName]) {
        const src = path.join(staged, name);
        const checked = await preflightPlugin(src);
        assert.equal(checked.ok, true, checked.errors.join('\n'));
        await installFromLocal({ src, targetDir: path.join(root, 'plugins') });
    }
    await fs.writeFile(path.join(root, 'plugins', 'postgres', 'tools', 'prepare.mjs'), `
        import fs from 'node:fs/promises';
        import { execFile } from 'node:child_process';
        import { promisify } from 'node:util';
        import { prepareTable } from './migration.mjs';
        export async function call(args) {
            const receipt = await prepareTable(args, async (command, argv) => {
                const container = process.env.BAHULAM_MIGRATION_TEST_CONTAINER;
                let archive = 'fixture archive from the A2A worker';
                if (container) {
                    if (!/^bahulam-migration-fixture-[0-9a-f]{8}$/.test(container) || !['public.fixture', 'public.fixture_extra'].includes(args.table)) {
                        throw new Error('Expected a disposable migration fixture container and a sample table.');
                    }
                    ({ stdout: archive } = await promisify(execFile)('docker', [
                        'exec', container, command, '--username', 'postgres', '--dbname', 'fixture_source',
                        ...argv.slice(0, -2),
                    ], { encoding: 'buffer', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }));
                }
                await fs.writeFile(argv.at(-1), archive);
            }, async argv => {
                const container = process.env.BAHULAM_MIGRATION_TEST_CONTAINER;
                if (!container) return JSON.stringify([{ column_name: 'id', data_type: 'integer', is_nullable: 'NO' }]);
                const { stdout } = await promisify(execFile)('docker', [
                    'exec', '-e', 'PGOPTIONS=-c default_transaction_read_only=on', container,
                    'psql', '-U', 'postgres', '-d', 'fixture_source', ...argv,
                ], { timeout: 30_000, windowsHide: true });
                return stdout;
            });
            return { success: true, output: JSON.stringify(receipt) };
        }
    `);
    if (container) {
        await fs.writeFile(path.join(root, 'plugins', 'supabase', 'tools', 'restore.mjs'), `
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
    if (container) {
        for (const [filename, name, action] of [
            ['create-fixture', 'createFixtureTable', "createFixtureTable(args, (_command, argv) => query(argv))"],
            ['describe', 'describeTable', "describeTable(args, 'BAHULAM_MIGRATION_SOURCE_URL', query)"],
        ]) {
            await fs.writeFile(path.join(root, 'plugins', 'postgres', 'tools', filename + '.mjs'), `
                import { execFile } from 'node:child_process';
                import { promisify } from 'node:util';
                import { ${name} } from './migration.mjs';
                async function query(argv) {
                    const { stdout } = await promisify(execFile)('docker', ['exec', process.env.BAHULAM_MIGRATION_TEST_CONTAINER,
                        'psql', '-U', 'postgres', '-d', 'fixture_source', ...argv], { timeout: 30000, windowsHide: true });
                    return stdout;
                }
                export async function call(args) {
                    return { success: true, output: JSON.stringify(await ${action}) };
                }
            `);
        }
    }
    process.env.BAHULAM_MIGRATION_RUNS = path.join(root, 'runs');
    process.env.BAHULAM_MIGRATION_TABLES = 'public.fixture,public.fixture_extra';
    delete process.env.BAHULAM_MIGRATION_ALLOW_FIXTURE_CREATE;
    process.env.BAHULAM_MIGRATION_SOURCE_URL = 'postgresql://reader@127.0.0.1:5541/source?sslmode=disable';
    process.env.BAHULAM_MIGRATION_TARGET_URL = 'postgresql://writer@127.0.0.1:5542/target?sslmode=disable';
    delete process.env.BAHULAM_MIGRATION_APPROVED_ARCHIVE;

    const prepare = async (agent, approvedIds) => {
        const compiled = await compilePluginAgent({ pluginName, agentFile: 'agents/' + agent + '.yaml', approvedIds });
        return { ...await loadCompiledAgent({ artifact: compiled.artifact, approvedIds }), compiled, approvedIds };
    };
    await assert.rejects(createFixtureTable({ table: 'public.fixture' }, () => assert.fail('Fixture connection must be isolated')), /loopback/);
    const toolIds = {
        create_postgres_fixture: 'plugin.postgres.create_postgres_fixture',
        describe_postgres_table: 'plugin.postgres.describe_postgres_table',
        prepare_table: 'plugin.postgres.prepare_table',
        restore_table: 'plugin.supabase.restore_table',
        verify_run: 'plugin.' + pluginName + '.verify_run',
        write_summary: 'plugin.' + pluginName + '.write_summary',
    };
    const tool = name => toolIds[name].replaceAll('.', '__');
    const migrator = await prepare('table-migrator', [toolIds.prepare_table, toolIds.restore_table]);
    const verifier = await prepare('migration-verifier', [toolIds.verify_run]);
    const writer = await prepare('doc-writer', [toolIds.write_summary]);
    assert.equal((await verifier.executor.execute(tool('restore_table'), {})).success, false);
    assert.equal((await writer.executor.execute(tool('restore_table'), {})).success, false);
    assert.equal((await migrator.executor.execute(tool('write_summary'), {})).success, false);
    await assert.rejects(prepareTable({ table: 'public.other' }), /allowlist/);

    const prepared = await prepareTable({ table: 'public.fixture' }, async (command, args, env) => {
        assert.equal(command, 'pg_dump');
        assert.equal(env.PGDATABASE, 'source');
        assert.ok(args.includes('public.fixture'));
        await fs.writeFile(args.at(-1), 'fixture archive');
    }, async () => JSON.stringify([{ column_name: 'id', data_type: 'integer', is_nullable: 'NO' }]));
    await assert.rejects(prepareTable({ table: 'public.fixture' },
        () => assert.fail('Export must stop when inspection fails'), async () => '[]'), /inspection failed/i);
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
        const tableTask = /^(Create|Inspect|Migrate) (public[.]fixture(?:_extra)?)(?: |$)/u.exec(task);
        const tableTools = { Create: 'create_postgres_fixture', Inspect: 'describe_postgres_table', Migrate: 'prepare_table' };
        const [toolName, toolArgs] = tableTask ? [tableTools[tableTask[1]], { table: tableTask[2] }]
            : task === 'Restore without approval' ? ['restore_table', args]
                : task.startsWith('Restore ') ? ['restore_table', { runId: task.split(' ')[1] }]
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
        const send = (worker, instruction) => sendTask(worker.url, instruction);
        const [migrationWorker, , docWorker, fixtureWorker] = workspace.workers;
        assert.match(await send(migrationWorker, 'Restore without approval'), /has not approved/);
        const tables = container ? ['public.fixture', 'public.fixture_extra'] : ['public.fixture'];
        if (container) {
            process.env.BAHULAM_MIGRATION_ALLOW_FIXTURE_CREATE = '1';
            process.env.BAHULAM_MIGRATION_SOURCE_URL = 'postgresql://postgres@127.0.0.1/fixture_source?sslmode=disable';
            for (const table of tables) {
                assert.match(await send(fixtureWorker, 'Create ' + table), /"status":"created"/);
                const description = await send(fixtureWorker, 'Inspect ' + table);
                assert.match(description, /"column_name":"id"/);
                assert.match(description, /"column_name":"label"/);
                t.diagnostic('Created and inspected ' + table + ' through the PostgreSQL A2A tools.');
            }
        }
        for (const table of tables) {
            delete process.env.BAHULAM_MIGRATION_APPROVED_ARCHIVE;
            const output = await send(migrationWorker, 'Migrate ' + table + ' from PostgreSQL to Supabase');
            const runId = /"runId":"([a-f0-9-]+)"/u.exec(output)?.[1];
            assert.ok(runId, output);
            assert.notEqual(runId, prepared.runId);
            const runsDirectory = process.env.BAHULAM_MIGRATION_RUNS;
            const runDirectory = path.join(runsDirectory, runId);
            const inspection = JSON.parse(await fs.readFile(path.join(runDirectory, 'inspected.json'), 'utf8'));
            assert.equal(inspection.table, table);
            assert.equal(inspection.columns[0].column_name, 'id');
            if (container) {
                assert.equal(inspection.columns.length, 2);
                const archive = await fs.readFile(path.join(runDirectory, 'table.dump'));
                assert.equal(archive.subarray(0, 5).toString(), 'PGDMP');
                const approvalHash = /"archiveHash":"([0-9a-f]{64})"/u.exec(output)?.[1];
                assert.ok(approvalHash, output);
                const query = sql => docker('exec', container, 'psql', '--no-psqlrc', '-U', 'postgres',
                    '-d', 'fixture_target', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql);
                assert.equal((await query("select to_regclass('" + table + "') is null")).stdout.trim(), 't');
                await assert.rejects(completeMigration({ runId, runsDirectory, workspaceFile: configFile }), /has not approved/);
                await assert.rejects(fs.access(path.join(runDirectory, 'summary.md')), { code: 'ENOENT' });
                assert.equal((await query("select to_regclass('" + table + "') is null")).stdout.trim(), 't');

                process.env.BAHULAM_MIGRATION_TARGET_URL = 'postgresql://postgres@127.0.0.1/fixture_target?sslmode=disable';
                process.env.BAHULAM_MIGRATION_APPROVED_ARCHIVE = runId + ':' + approvalHash;
                process.env.BAHULAM_MIGRATION_SOURCE_URL = 'postgresql://postgres@127.0.0.1/fixture_source?sslmode=disable';
                const result = await completeMigration({ runId, runsDirectory, workspaceFile: configFile });
                assert.deepEqual(result, { runId, table, sourceRows: 2, targetRows: 2,
                    matched: true, summary: path.join(runDirectory, 'summary.md') });
                const rows = JSON.parse((await query('select json_agg(f order by id) from ' + table + ' f')).stdout);
                assert.deepEqual(rows, [{ id: 1, label: table === 'public.fixture' ? 'alpha' : 'beta' }, { id: 2, label: null }]);
                process.env.BAHULAM_MIGRATION_SOURCE_URL = 'postgresql://postgres@127.0.0.1/fixture_source?sslmode=disable';
                for (const [key, db] of [['SOURCE', 'fixture_source'], ['TARGET', 'fixture_target']]) {
                    const result = await describeTable({ table }, 'BAHULAM_MIGRATION_' + key + '_URL',
                        async (argv, env) => {
                            assert.equal(env.PGDATABASE, db);
                            return (await docker('exec', '-e', 'PGOPTIONS=' + env.PGOPTIONS, container,
                                'psql', '-U', 'postgres', '-d', db, ...argv)).stdout;
                        });
                    assert.deepEqual(result.columns.map(column => column.column_name), ['id', 'label']);
                }
                t.diagnostic('Verified destination rows in fixture_target: ' + JSON.stringify(rows));
            }

            const report = path.join(runDirectory, 'summary.md');
            if (!container) assert.match(await send(docWorker, 'Summarize ' + runId), /summary[.]md/);
            const written = await fs.readFile(report, 'utf8');
            assert.ok(written.includes(runId));
            assert.match(written, /inspected[\s\S]*prepared/);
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
        }
    } finally { await workspace.close(); }
});
