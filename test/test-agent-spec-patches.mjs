import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
    approveRepositoryPatch, inspectRepositoryPatch, stageRepositoryPatch, validatePatchPolicy,
} from '../src/agents/agent-spec-patches.mjs';

test('sandbox proposal stays off the checkout until the exact patch is approved', async t => {
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'bahulam-patch-test-'));
    const repo = path.join(fixture, 'repo');
    const home = path.join(fixture, 'home');
    const previous = process.env.BAHULAM_HOME;
    process.env.BAHULAM_HOME = home;
    t.after(async () => {
        if (previous === undefined) delete process.env.BAHULAM_HOME;
        else process.env.BAHULAM_HOME = previous;
        await fs.rm(fixture, { recursive: true, force: true });
    });
    await fs.mkdir(repo);
    await fs.mkdir(home);
    const file = path.join(repo, 'proof.txt');
    await fs.writeFile(file, 'original\n');
    const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', '--local', 'core.autocrlf', 'false']);
    git(['add', '--', 'proof.txt']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base']);
    const revision = git(['rev-parse', 'HEAD']).trim();
    const task = { taskId: 'fixture-task', signal: new AbortController().signal };
    const input = { cwd: repo, filename: 'proof.txt', content: 'approved update\n', task,
        definitionHash: 'a'.repeat(64), configuration: { composeFile: 'fixture-compose' } };
    const frame = patch => 'BAHULAM_PATCH:' + Buffer.from(patch).toString('base64');
    const patch = '--- a/proof.txt\n+++ b/proof.txt\n@@ -1 +1 @@\n-original\n+approved update\n';
    const evidence = { status: 'pass', sandbox_id: 'sandbox-fixture', revision,
        stdout_tail_16k: frame(patch) };

    assert.throws(() => validatePatchPolicy({
        tools: { allow: ['builtin.propose_patch', 'builtin.repo_write_file'] },
        execution: { kind: 'a2a', access: 'read-write', root: '.' },
    }), /direct repository write/);
    await assert.rejects(stageRepositoryPatch({ ...input, filename: '../outside.txt' }), /repository-relative/);
    await assert.rejects(stageRepositoryPatch({ ...input, runSandbox: async () => ({ status: 'not-run' }) }), /OpenSandbox/);
    await assert.rejects(stageRepositoryPatch({ ...input, runSandbox: async () => ({
        ...evidence, stdout_tail_16k: frame(patch + '--- /dev/null\n+++ b/unrelated.txt\n@@ -0,0 +1 @@\n+extra\n'),
    }) }), /exactly the proposed/);

    const proposal = await stageRepositoryPatch({ ...input, runSandbox: async () => evidence });
    const review = await inspectRepositoryPatch(repo, proposal.id);
    assert.equal(review.patch, patch);
    assert.equal(review.definitionHash, input.definitionHash);
    assert.equal(await fs.readFile(file, 'utf8'), 'original\n');
    await assert.rejects(approveRepositoryPatch(repo, proposal.id, 'b'.repeat(64)), /exact reviewed/);
    await fs.writeFile(file, 'user edit\n');
    await assert.rejects(approveRepositoryPatch(repo, proposal.id, proposal.patchHash), /differs from/);
    assert.equal(await fs.readFile(file, 'utf8'), 'user edit\n');

    await fs.writeFile(file, 'original\n');
    const result = await approveRepositoryPatch(repo, proposal.id, proposal.patchHash);
    assert.ok(result.appliedAt);
    assert.equal(await fs.readFile(file, 'utf8'), 'approved update\n');
    assert.match(git(['status', '--porcelain=v1']), /^ M proof\.txt/m);

    const newContent = '+new file\n';
    const create = await stageRepositoryPatch({
        ...input, filename: 'new.txt', content: 'new file\n',
        runSandbox: async () => ({ ...evidence, stdout_tail_16k: frame('--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n' + newContent) }),
    });
    await assert.rejects(fs.lstat(path.join(repo, 'new.txt')), { code: 'ENOENT' });
    await approveRepositoryPatch(repo, create.id, create.patchHash);
    assert.equal(await fs.readFile(path.join(repo, 'new.txt'), 'utf8'), 'new file\n');
});
