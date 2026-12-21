import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { indexDir } from '../../core/paths.mjs';
import { createToolExecutor } from '../../core/tool-executor.mjs';
import { createProjectRetriever } from '../knowledge-engine.mjs';
import { createCodeAdmission } from './admission.mjs';

test('owner admission isolates committed source, project scope and index storage', async (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-v2-admission-'));
    const oldHome = process.env.BAHULAM_HOME;
    t.after(() => {
        if (oldHome === undefined) delete process.env.BAHULAM_HOME;
        else process.env.BAHULAM_HOME = oldHome;
    });
    const directory = (name) => fs.realpathSync.native(fs.mkdirSync(path.join(temp, name), { recursive: true }));
    const home = directory('home');
    const project = directory('project');
    const sibling = directory('sibling');
    process.env.BAHULAM_HOME = home;

    const git = (root, args, input) => execFileSync('git', ['-C', root, ...args], {
        input, encoding: 'utf8', windowsHide: true,
    }).trim();
    const commitFixture = (root, content) => {
        git(root, ['init', '-q']);
        fs.writeFileSync(path.join(root, 'probe.js'), content);
        git(root, ['add', '--', 'probe.js']);
        const linkBlob = git(root, ['hash-object', '-w', '--stdin'], '../sibling/probe.js');
        git(root, ['update-index', '--add', '--cacheinfo', `120000,${linkBlob},link.js`]);
        const tree = git(root, ['write-tree']);
        return git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
            'commit-tree', tree], 'Synthetic fixture\n');
    };
    const revision = commitFixture(project, 'export const marker = "committed";\n');
    const otherRevision = commitFixture(sibling, 'export const marker = "sibling";\n');
    fs.writeFileSync(path.join(project, 'probe.js'), 'dirty-only text\n');
    fs.writeFileSync(path.join(project, 'untracked.js'), 'untracked text\n');
    let mayRetrieve = false;
    let mayIndex = true;
    const authorize = ({ projectRoot, revision: granted, operation }) =>
        projectRoot === project && granted === revision && (operation === 'index' ? mayIndex : mayRetrieve);
    const admission = createCodeAdmission({ projectRoot: project, revision, authorize });
    assert.equal(admission.verifyIndex(project, revision).revision, revision);
    assert.match(admission.readCommittedSource(project, revision, 'probe.js').toString(), /committed/);
    assert.throws(() => admission.readCommittedSource(project, revision, 'untracked.js'), {
        code: 'ERR_KNOWLEDGE_ENGINE_SOURCE_UNAVAILABLE',
    });
    assert.throws(() => admission.readCommittedSource(project, revision, 'link.js'), {
        code: 'ERR_KNOWLEDGE_ENGINE_SOURCE_UNAVAILABLE',
    });
    assert.throws(() => admission.readCommittedSource(project, revision, '../sibling/probe.js'), {
        code: 'ERR_KNOWLEDGE_ENGINE_INVALID_SOURCE',
    });
    assert.throws(() => admission.verifyRetrieval(project, revision), { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
    mayRetrieve = true;
    assert.equal(admission.verifyRetrieval(project, revision).projectHash, admission.identity.projectHash);
    assert.throws(() => admission.verifyRetrieval(sibling, revision), { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
    assert.throws(() => admission.verifyRetrieval(project, otherRevision), { code: 'ERR_KNOWLEDGE_ENGINE_REVISION_MISMATCH' });
    const executor = createToolExecutor({ deferProjectIndex: true });
    const [registered] = await executor.registerProjectRoots([project]);
    const siblingRead = await executor.execute('read_file', {
        file_path: path.join(sibling, 'probe.js'), project_id: registered.resource.project_id,
    });
    assert.equal(siblingRead.success, true);
    assert.throws(() => createCodeAdmission({ projectRoot: sibling, revision: otherRevision, authorize }), {
        code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE',
    });
    for (const bad of [undefined, 'HEAD', 'ab', '../sibling']) {
        assert.throws(() => createCodeAdmission({ projectRoot: project, revision: bad, authorize: () => true }), {
            code: 'ERR_KNOWLEDGE_ENGINE_REVISION_MISMATCH',
        });
    }
    assert.throws(() => createCodeAdmission({ projectRoot: project, revision: '0'.repeat(40), authorize: () => true }), {
        code: 'ERR_KNOWLEDGE_ENGINE_SOURCE_UNAVAILABLE',
    });
    const alias = path.join(temp, 'alias');
    fs.symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => createCodeAdmission({ projectRoot: alias, revision, authorize: () => true }), {
        code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE',
    });
    assert.throws(() => admission.verifyRetrieval(project + path.sep + '.', revision), {
        code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE',
    });
    const legacy = createProjectRetriever(project);
    assert.equal(legacy.indexDir, indexDir(project));
    fs.mkdirSync(legacy.indexDir, { recursive: true });
    const marker = path.join(legacy.indexDir, 'legacy.txt');
    fs.writeFileSync(marker, 'legacy');
    const v2 = admission.indexLocation(project, revision, 'index');
    assert.equal(v2, path.join(path.dirname(legacy.indexDir), 'indexes', 'v2', 'code'));
    fs.mkdirSync(path.dirname(v2), { recursive: true });
    fs.symlinkSync(legacy.indexDir, v2, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => admission.indexLocation(project, revision, 'retrieve'), {
        code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE',
    });
    assert.equal(fs.readFileSync(marker, 'utf8'), 'legacy');
    mayIndex = false;
    assert.throws(() => admission.readCommittedSource(project, revision, 'probe.js'), {
        code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE',
    });
    mayRetrieve = false;
    assert.throws(() => admission.verifyRetrieval(project, revision), { code: 'ERR_KNOWLEDGE_ENGINE_UNAUTHORIZED_SCOPE' });
    assert.throws(() => createProjectRetriever(project, 'v2'), { code: 'ERR_KNOWLEDGE_ENGINE_UNAVAILABLE' });
});
