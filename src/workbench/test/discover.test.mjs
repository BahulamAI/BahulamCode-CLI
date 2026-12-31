import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:net';
import { discoverRepos, assertAgentPortsAvailable, startWorkbenchAgents } from '../discover.mjs';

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

test('Workbench reuses healthy agents started by workbench init', async () => {
    const repo = { root: '/tmp/registered-repo', name: 'registered-repo', hash: '0123456789abcdef' };
    const workerPort = 20000 + (Number.parseInt(repo.hash.slice(0, 8), 16) % 20000);
    const agents = await startWorkbenchAgents([repo], {
        orchestratorPort: 18777,
        probe: async url => ({
            ok: true,
            httpStatus: 200,
            name: new URL(url).port === '18777' ? 'Bahulam agent:orchestrator' : 'Bahulam agent:worker',
            local: true,
        }),
    });
    assert.equal(agents.allHealthy, true);
    assert.deepEqual(agents.pids, []);
    assert.equal(agents.orchestrator.process, null);
    assert.equal(agents.workers[0].process, null);
    assert.deepEqual(agents.probes.map(probe => probe.port), [18777, workerPort]);
});

test('discovery starts native workers unless an explicit sandbox Compose path is supplied', async () => {
    for (const sandboxCompose of [null, '/deployment/docker-compose.yml']) {
        const spawned = [];
        const probes = new Map();
        await startWorkbenchAgents([{ root: '/repo', name: 'repo', hash: '0123456789abcdef' }], {
            orchestratorPort: 18777, sandboxCompose,
            assertPortsAvailable: async () => {},
            spawnProcess: args => { spawned.push(args); return { pid: 100 + spawned.length, stopped: new Promise(() => {}) }; },
            probe: async url => {
                const count = (probes.get(url) || 0) + 1;
                probes.set(url, count);
                return { ok: count > 1, local: true, httpStatus: 200,
                    name: new URL(url).port === '18777' ? 'Bahulam agent:orchestrator' : 'Bahulam agent:worker' };
            },
        });
        assert.deepEqual(spawned[0].args, ['--local']);
        assert.deepEqual(spawned[1].args, sandboxCompose ? ['--local', '--sandbox-compose', sandboxCompose] : ['--local']);
        assert.equal(spawned[1].cwd, '/repo');
    }
});
