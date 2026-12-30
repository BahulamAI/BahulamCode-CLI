import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const TABLE = /^[a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62}$/u;
const RUN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function directory(runId) {
    if (!RUN.test(runId)) throw new Error('Expected a migration run UUID.');
    const root = process.env.BAHULAM_MIGRATION_RUNS;
    if (!root || !path.isAbsolute(root)) throw new Error('Configure an absolute BAHULAM_MIGRATION_RUNS directory.');
    return path.join(root, runId);
}

function connectionEnv(key) {
    let url;
    try { url = new URL(process.env[key]); } catch { throw new Error('Configure ' + key + ' as a PostgreSQL connection URL.'); }
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username
        || url.pathname.length < 2 || url.hash || [...url.searchParams.keys()].some(name => name !== 'sslmode')) {
        throw new Error('Expected a PostgreSQL URL with host, user and database and optional sslmode.');
    }
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,62}$/u.test(database)) throw new Error('Unsupported PostgreSQL database name.');
    const sslmode = url.searchParams.get('sslmode') || 'verify-full';
    if (!['verify-full', 'disable'].includes(sslmode)
        || (sslmode === 'disable' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
        throw new Error('Use sslmode=verify-full or disable TLS only for a loopback fixture.');
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !name.toUpperCase().startsWith('PG') && !name.toUpperCase().startsWith('BAHULAM_MIGRATION_')));
    return { ...env, PGHOST: url.hostname.replace(/^\[|\]$/gu, ''), PGPORT: url.port || '5432',
        PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
        PGDATABASE: database, PGSSLMODE: sslmode, PGCONNECT_TIMEOUT: '10' };
}

async function pg(command, args, env) {
    try { await execute(command, args, { env, timeout: 120_000, windowsHide: true }); }
    catch (error) {
        if (error.code === 'ENOENT') throw new Error(command + ' is missing from PATH.');
        throw new Error(command + ' failed. Check the database connection, client version and table dependencies. Exit code ' + (error.code ?? 'unknown') + '.');
    }
}

async function hashArchive(filename) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(filename)) hash.update(chunk);
    return hash.digest('hex');
}

const eventPath = (dir, name) => path.join(dir, name + '.json');
async function record(dir, name, data) {
    await fs.writeFile(eventPath(dir, name), JSON.stringify({ ...data, time: new Date().toISOString() }) + '\n',
        { flag: 'wx', mode: 0o600 });
}
async function read(dir, name) {
    try { return JSON.parse(await fs.readFile(eventPath(dir, name), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function createFixtureTable({ table }, runPg = pg) {
    const allowlist = (process.env.BAHULAM_MIGRATION_TABLES || '').split(',').map(value => value.trim());
    if (!['public.fixture', 'public.fixture_extra'].includes(table) || !allowlist.includes(table)) {
        throw new Error('Fixture creation supports allowlisted public.fixture and public.fixture_extra tables.');
    }
    const env = connectionEnv('BAHULAM_MIGRATION_SOURCE_URL');
    if (process.env.BAHULAM_MIGRATION_ALLOW_FIXTURE_CREATE !== '1'
        || env.PGDATABASE !== 'fixture_source' || !['127.0.0.1', 'localhost', '::1'].includes(env.PGHOST)) {
        throw new Error('Fixture creation requires an explicitly enabled loopback fixture_source database.');
    }
    const label = table === 'public.fixture' ? 'alpha' : 'beta';
    const sql = 'CREATE TABLE ' + table + ' (id integer PRIMARY KEY, label text); '
        + 'INSERT INTO ' + table + " VALUES (1, '" + label + "'), (2, NULL);";
    await runPg('psql', ['--no-psqlrc', '--no-password', '--single-transaction',
        '--set=ON_ERROR_STOP=1', '--command', sql], env);
    return { table, rowsInserted: 2, status: 'created' };
}

export async function prepareTable({ table }, runPg = pg, inspectRows = readTableRows) {
    const allowlist = (process.env.BAHULAM_MIGRATION_TABLES || '').split(',').map(value => value.trim());
    if (!TABLE.test(table) || !allowlist.includes(table)) throw new Error('Table is outside the configured migration allowlist.');
    const env = connectionEnv('BAHULAM_MIGRATION_SOURCE_URL');
    const runId = randomUUID();
    const dir = directory(runId);
    await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    await fs.mkdir(dir, { mode: 0o700 });
    const archive = path.join(dir, 'table.dump');
    await record(dir, 'prepared-request', { table });
    let inspection;
    try {
        inspection = await describeTable({ table }, 'BAHULAM_MIGRATION_SOURCE_URL', inspectRows);
        await record(dir, 'inspected', inspection);
    } catch (error) {
        await record(dir, 'prepare-failed', { table, stage: 'inspection' });
        throw new Error('Table inspection failed for run ' + runId + '. ' + error.message);
    }
    try {
        await runPg('pg_dump', ['--no-password', '--format=custom', '--strict-names', '--no-owner',
            '--no-privileges', '--table', table, '--file', archive], env);
        const archiveHash = await hashArchive(archive);
        await record(dir, 'prepared', { table, archiveHash });
        return { runId, table, columns: inspection.columns.length, archiveHash, status: 'prepared' };
    } catch {
        await record(dir, 'prepare-failed', { table });
        throw new Error('Archive preparation failed for run ' + runId + '. Check pg_dump availability and source access.');
    }
}

export async function restoreTable({ runId }, runPg = pg) {
    const dir = directory(runId);
    const prepared = await read(dir, 'prepared');
    if (!prepared) throw new Error('No prepared archive exists for this run.');
    const approval = process.env.BAHULAM_MIGRATION_APPROVED_ARCHIVE;
    if (approval !== runId + ':' + prepared.archiveHash) throw new Error('The operator has not approved this run and archive hash.');
    const env = connectionEnv('BAHULAM_MIGRATION_TARGET_URL');
    const archive = path.join(dir, 'table.dump');
    if (await hashArchive(archive) !== prepared.archiveHash) throw new Error('Archive hash differs from the approved receipt.');
    if (await read(dir, 'restore-completed')) return { runId, table: prepared.table, status: 'restored' };
    await record(dir, 'restore-started', { table: prepared.table, archiveHash: prepared.archiveHash });
    try {
        await runPg('pg_restore', ['--no-password', '--dbname', env.PGDATABASE, '--single-transaction',
            '--exit-on-error', '--no-owner', '--no-privileges', '--no-tablespaces', archive], env);
    } catch (error) {
        await record(dir, 'restore-failed', { table: prepared.table });
        throw error;
    }
    await record(dir, 'restore-completed', { table: prepared.table, archiveHash: prepared.archiveHash });
    return { runId, table: prepared.table, status: 'restored' };
}

async function readTableRows(args, env) {
    try {
        const { stdout } = await execute('psql', args, {
            env, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 60_000, windowsHide: true,
        });
        return stdout;
    } catch {
        throw new Error('Could not compare rows using psql. Check read access, client availability and the 4 MiB comparison limit.');
    }
}

export async function describeTable({ table }, connection, query = readTableRows) {
    const allowlist = (process.env.BAHULAM_MIGRATION_TABLES || '').split(',').map(value => value.trim());
    if (!TABLE.test(table) || !allowlist.includes(table)) throw new Error('Table is outside the configured allowlist.');
    const [schema, name] = table.split('.');
    const sql = "SELECT coalesce(json_agg(row_to_json(c)), '[]'::json) FROM ("
        + 'SELECT column_name, data_type, is_nullable FROM information_schema.columns '
        + "WHERE table_schema = '" + schema + "' AND table_name = '" + name + "' ORDER BY ordinal_position) c";
    const env = { ...connectionEnv(connection), PGOPTIONS: '-c default_transaction_read_only=on' };
    const output = await query(['--no-psqlrc', '--no-password', '--quiet', '--tuples-only', '--no-align',
        '--set=ON_ERROR_STOP=1', '--command', sql], env);
    const columns = JSON.parse(output.toString());
    if (!columns.length) throw new Error('Table is missing or not visible on the configured connection.');
    return { table, columns };
}

export async function verifyRun({ runId }, readRows = readTableRows) {
    const dir = directory(runId);
    const restored = await read(dir, 'restore-completed');
    if (!restored || !TABLE.test(restored.table)) throw new Error('Verification requires a completed restore for this run.');
    const previous = await read(dir, 'verification');
    if (previous) return { runId, ...previous };

    const table = restored.table.split('.').map(part => '"' + part + '"').join('.');
    const sql = 'COPY (SELECT to_jsonb(r)::text COLLATE "C" FROM ' + table + ' r ORDER BY 1) TO STDOUT';
    const argv = ['--no-psqlrc', '--no-password', '--quiet', '--set=ON_ERROR_STOP=1', '--command', sql];
    async function fingerprint(key) {
        const env = { ...connectionEnv(key), PGOPTIONS: '-c default_transaction_read_only=on' };
        const rows = Buffer.from(await readRows(argv, env));
        if (rows.length > 4 * 1024 * 1024) throw new Error('Table exceeds the 4 MiB comparison limit.');
        return { count: rows.reduce((count, byte) => count + Number(byte === 10), 0),
            hash: createHash('sha256').update(rows).digest('hex') };
    }
    const [source, target] = await Promise.all([
        fingerprint('BAHULAM_MIGRATION_SOURCE_URL'), fingerprint('BAHULAM_MIGRATION_TARGET_URL'),
    ]);
    const result = { table: restored.table, archiveHash: restored.archiveHash, sourceRows: source.count,
        targetRows: target.count, matched: source.hash === target.hash };
    try { await record(dir, 'verification', result); }
    catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return { runId, ...await read(dir, 'verification') };
    }
    return { runId, ...result };
}

export async function writeSummary({ runId }) {
    const dir = directory(runId);
    const steps = ['prepared-request', 'inspected', 'prepared', 'prepare-failed', 'restore-started', 'restore-failed', 'restore-completed', 'verification'];
    const events = [];
    for (const name of steps) {
        const event = await read(dir, name);
        if (event) events.push({ name, ...event });
    }
    if (!events.length || !TABLE.test(events[0].table)) throw new Error('No recorded migration exists for this run.');
    const archive = events.find(event => event.name === 'prepared');
    const inspection = events.find(event => event.name === 'inspected');
    const verification = events.find(event => event.name === 'verification');
    const report = path.join(dir, 'summary.md');
    const temporary = report + '.' + randomUUID() + '.tmp';
    const lines = ['# PostgreSQL table migration', '', '- Run ' + runId, '- Table `' + events[0].table + '`',
        ...(archive ? ['- Archive SHA-256 `' + archive.archiveHash + '`'] : []), '',
        ...(inspection ? ['- Inspected columns ' + inspection.columns.length, ''] : []),
        ...(verification ? ['## Verification', '', '- Rows match ' + (verification.matched ? 'yes' : 'no'),
            '- Source rows ' + verification.sourceRows, '- Destination rows ' + verification.targetRows, ''] : []),
        '## Recorded events', '', ...events.map(event => '- ' + event.time + ' ' + (event.name === 'verification' ? (event.matched ? 'verified' : 'verification-mismatch') : event.name)), ''];
    try {
        await fs.writeFile(temporary, lines.join('\n'), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, report);
    } finally { await fs.rm(temporary, { force: true }); }
    return { runId, report };
}
