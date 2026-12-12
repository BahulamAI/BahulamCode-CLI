import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    quoteShell, toRepoRelative,
    runReadInSandbox, runListInSandbox, runSearchInSandbox,
} from '../shell-sandbox-adapter.mjs';

const SANDBOX = { manager: 'M', composeFile: '/repo/docker-compose.yml', cwd: '/repo', agentId: 'id-1', agentSlug: 'worker' };

function stubRun(opts = {}) {
    let received = null;
    const fn = async (o) => {
        received = o;
        return { status: 'pass', exit_code: 0, stdout_tail_16k: opts.out ?? 'RESULT', stderr_tail_16k: '' };
    };
    return { fn, received: () => received };
}

test('quoteShell: wraps in single quotes and escapes inner quotes', () => {
    assert.equal(quoteShell('stats.mjs'), "'stats.mjs'");
    assert.equal(quoteShell("a'b"), "'a'\\''b'");
});

test('toRepoRelative: absolute host path -> repo-relative', () => {
    assert.equal(toRepoRelative('/repo/stats.mjs', '/repo'), 'stats.mjs');
    assert.equal(toRepoRelative('/repo/data/sample.csv', '/repo'), 'data/sample.csv');
});

test('toRepoRelative: relative path stays relative', () => {
    assert.equal(toRepoRelative('stats.mjs', '/repo'), 'stats.mjs');
});

test('toRepoRelative: repo root -> .', () => {
    assert.equal(toRepoRelative('/repo', '/repo'), '.');
});

test('toRepoRelative: outside repo -> null', () => {
    assert.equal(toRepoRelative('/other/file.txt', '/repo'), null);
    assert.equal(toRepoRelative('../../etc/passwd', '/repo'), null);
});

test('runReadInSandbox: full read -> cat <rel>', async () => {
    const { fn, received } = stubRun({ out: 'line1\nline2' });
    const r = await runReadInSandbox({ file_path: '/repo/stats.mjs' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(r.success, true);
    assert.equal(r.output, 'line1\nline2');
    assert.equal(r._tool, 'read_file');
    assert.equal(r.content, 'line1\nline2');
    assert.equal(r.relative_path, 'stats.mjs');
    assert.equal(received().command, "cat './stats.mjs'");
});

test('read_file accepts path alias and search_code accepts query alias', async () => {
    const { fn, received } = stubRun({ out: 'match' });
    const read = await runReadInSandbox({ path: 'stats.mjs' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(read.success, true);
    const search = await runSearchInSandbox({ query: 'needle' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(search.success, true);
    assert.match(received().command, /'needle'/);
});

test('runReadInSandbox: start+end -> sed range', async () => {
    const { fn, received } = stubRun();
    await runReadInSandbox({ file_path: '/repo/stats.mjs', start_line: 2, end_line: 4 }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(received().command, "sed -n '2,4p' './stats.mjs'");
});

test('runReadInSandbox: start only -> tail -n +N', async () => {
    const { fn, received } = stubRun();
    await runReadInSandbox({ file_path: '/repo/stats.mjs', start_line: 3 }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(received().command, "tail -n +3 './stats.mjs'");
});

test('runReadInSandbox: ranges starting at line one honor end and limit', async () => {
    const { fn, received } = stubRun();
    await runReadInSandbox({ file_path: 'stats.mjs', start_line: 1, end_line: 3 }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(received().command, "sed -n '1,3p' './stats.mjs'");
    await runReadInSandbox({ file_path: 'stats.mjs', limit: 2 }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(received().command, "sed -n '1,2p' './stats.mjs'");
});

test('read, list and search treat dash-prefixed names as paths', async () => {
    const { fn, received } = stubRun();
    await runReadInSandbox({ file_path: '-secret' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(received().command, "cat './-secret'");
    await runListInSandbox({ path: '-dir' }, SANDBOX, { runSandboxCommand: fn });
    assert.match(received().command, /^find '\.\/-dir' /);
    await runSearchInSandbox({ pattern: '-needle', path: '-dir' }, SANDBOX, { runSandboxCommand: fn });
    assert.match(received().command, /^grep -rnE -- '-needle' '\.\/-dir' /);
});

test('runReadInSandbox: outside repo -> error, no sandbox call', async () => {
    let called = false;
    const fn = async () => { called = true; return {}; };
    const r = await runReadInSandbox({ file_path: '/etc/passwd' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(r.success, false);
    assert.match(r.output, /outside repository/);
    assert.equal(called, false);
});

test('runReadInSandbox: empty stdout -> empty-file message', async () => {
    const { fn } = stubRun({ out: '' });
    const r = await runReadInSandbox({ file_path: '/repo/empty.txt' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(r.success, true);
    assert.equal(r.output, '[File exists but is empty]');
});

test('runListInSandbox: find command + maps list', async () => {
    const { fn, received } = stubRun({ out: 'a.js\nb.js' });
    const r = await runListInSandbox({ path: '/repo' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(r.success, true);
    assert.equal(r.output, 'a.js\nb.js');
    assert.deepEqual(r.files, ['a.js', 'b.js']);
    assert.match(received().command, /^find '\.' -type f/);
    assert.match(received().command, /node_modules/);
});

test('runListInSandbox: no files -> No matches found.', async () => {
    const { fn } = stubRun({ out: '' });
    const r = await runListInSandbox({ path: '/repo' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(r.output, 'No matches found.');
});

test('runSearchInSandbox: grep command + maps matches', async () => {
    const { fn, received } = stubRun({ out: 'stats.mjs:2:const file' });
    const r = await runSearchInSandbox({ pattern: 'readFileSync', path: '/repo' }, SANDBOX, { runSandboxCommand: fn });
    assert.equal(r.success, true);
    assert.match(received().command, /^grep -rnE -- 'readFileSync' '\.' /);
});

test('runSearchInSandbox: no pattern -> error', async () => {
    const r = await runSearchInSandbox({}, SANDBOX, {});
    assert.equal(r.success, false);
    assert.match(r.output, /pattern is required/);
});
