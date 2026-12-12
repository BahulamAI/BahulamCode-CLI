import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:net';
import { discoverRepos, assertAgentPortsAvailable } from '../discover.mjs';

function makeGitRepo(dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
}

test('discoverRepos: single repo (cwd has .git)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-single-'));
    makeGitRepo(tmp);
    const repos = discoverRepos(tmp);
    assert.equal(repos.length, 1);
    assert.equal(repos[0].root, tmp);
    assert.equal(repos[0].name, path.basename(tmp));
    assert.match(repos[0].hash, /^[0-9a-f]{16}$/);
    fs.rmSync(tmp, { recursive: true });
});

test('discoverRepos: multi-repo (cwd has no .git, children do)', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-multi-'));
    makeGitRepo(path.join(parent, 'repo-a'));
    makeGitRepo(path.join(parent, 'repo-b'));
    // non-git child should be skipped
    fs.mkdirSync(path.join(parent, 'not-a-repo'), { recursive: true });

    const repos = discoverRepos(parent);
    assert.equal(repos.length, 2);
    const names = repos.map(r => r.name).sort();
    assert.deepEqual(names, ['repo-a', 'repo-b']);
    for (const r of repos) {
        assert.match(r.hash, /^[0-9a-f]{16}$/);
    }
    fs.rmSync(parent, { recursive: true });
});

test('discoverRepos: empty dir (no repos found)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-empty-'));
    const repos = discoverRepos(tmp);
    assert.equal(repos.length, 0);
    fs.rmSync(tmp, { recursive: true });
});

test('discoverRepos: skips node_modules and hidden dirs', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-skip-'));
    makeGitRepo(path.join(parent, 'real-repo'));
    // node_modules with a .git inside should be skipped
    const nm = path.join(parent, 'node_modules', 'some-pkg');
    makeGitRepo(nm);
    // hidden dir with .git should be skipped
    const hidden = path.join(parent, '.cache');
    makeGitRepo(hidden);

    const repos = discoverRepos(parent);
    assert.equal(repos.length, 1);
    assert.equal(repos[0].name, 'real-repo');
    fs.rmSync(parent, { recursive: true });
});

test('agent startup rejects a port already owned by another session', async () => {
    const server = createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
        await assert.rejects(assertAgentPortsAvailable([port]), /close the existing Workbench session first/);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
    await assertAgentPortsAvailable([port]);
});
