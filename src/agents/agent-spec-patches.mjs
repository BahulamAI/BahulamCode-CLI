import fs from 'node:fs/promises';
import path from 'node:path';
import { userInfo } from 'node:os';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { bahulamHome, projectHash } from '../core/paths.mjs';
import { runSandboxCommand } from '../factory/sandbox-execution.mjs';
import { quoteShell } from '../sandbox/shell-sandbox-adapter.mjs';

export const PATCH_TOOL = 'builtin.propose_patch';
const MAX_CONTENT = 1800;
const MAX_BASE = 4096;
const MAX_PATCH = 10 * 1024;
const PATCH_FRAME = /^BAHULAM_PATCH:([A-Za-z0-9+/]+={0,2})$/u;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const gitExec = promisify(execFile);
const git = (cwd, args, signal) => gitExec('git', ['--literal-pathspecs', ...args], {
    cwd, signal, encoding: 'buffer', timeout: 10000, maxBuffer: MAX_PATCH * 2, windowsHide: true,
});
const patchIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const revisionPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const portablePart = /^[a-z0-9_][a-z0-9_.-]*$/iu;
const WindowsDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

export function validatePatchPolicy(definition) {
    const { tools, execution } = definition;
    if (!tools.allow.includes(PATCH_TOOL)) return;
    if (execution.kind !== 'a2a' || execution.access !== 'read-write' || execution.root !== '.') {
        throw new Error('Patch proposals require a compiled read-write A2A repository worker');
    }
    if (tools.allow.some(id => ['builtin.write_file', 'builtin.repo_write_file'].includes(id))) {
        throw new Error('A patch-review worker cannot also have a direct repository write grant');
    }
}

function validatePath(filename) {
    if (typeof filename !== 'string' || filename.length > 240 || filename.split('/').some(
        part => !portablePart.test(part) || part.endsWith('.') || WindowsDevice.test(part),
    )) throw new Error('Patch target must be a portable repository-relative file path with no hidden components');
    return filename;
}

async function gitRoot(cwd, signal) {
    const root = await fs.realpath(cwd);
    const { stdout } = await git(root, ['rev-parse', '--show-toplevel'], signal);
    if (await fs.realpath(stdout.toString().trim()) !== root) throw new Error('Use the assigned Git repository root');
    return root;
}

async function readHead(root, signal) {
    const { stdout } = await git(root, ['rev-parse', '--verify', 'HEAD'], signal);
    return stdout.toString().trim();
}

async function readBase(root, revision, filename, signal) {
    const { stdout } = await git(root, ['ls-tree', '-z', revision, '--', filename], signal);
    if (!stdout.length) return null;
    if (!/^100(644|755) blob [0-9a-f]+\t/u.test(stdout.toString())) {
        throw new Error('Patch target at the base revision must be a regular file');
    }
    const { stdout: blob } = await git(root, ['cat-file', 'blob', revision + ':' + filename], signal);
    if (blob.length > MAX_BASE || blob.includes(0)) throw new Error('Patch base must be a small UTF-8 text file');
    new TextDecoder('utf-8', { fatal: true }).decode(blob);
    return blob;
}

async function artifactRoot(root) {
    const home = await fs.realpath(bahulamHome());
    function outside(candidate) {
        const relative = path.relative(root, candidate);
        if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
            throw new Error('Store patch approvals outside the assigned checkout');
        }
        return candidate;
    }
    let directory = outside(home);
    for (const part of ['factory', 'patches', projectHash(root)]) {
        directory = path.join(directory, part);
        await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
        directory = outside(await fs.realpath(directory));
    }
    return directory;
}

async function reviewPatch(root, id) {
    if (!patchIdPattern.test(id)) throw new Error('Provide a valid proposal ID');
    const directory = path.join(await artifactRoot(root), id);
    const proposal = JSON.parse(await fs.readFile(path.join(directory, 'proposal.json'), 'utf8'));
    const patchFile = path.join(directory, 'change.patch');
    const bytes = await fs.readFile(patchFile);
    if (proposal.id !== id || proposal.projectRoot !== root || !revisionPattern.test(proposal.baseRevision)
        || !digestPattern.test(proposal.patchHash) || bytes.length > MAX_PATCH || sha256(bytes) !== proposal.patchHash) {
        throw new Error('Staged patch failed its integrity check');
    }
    validatePath(proposal.path);
    await checkPatchTarget(root, patchFile, proposal.path);
    return { directory, proposal, patchFile, bytes };
}

async function checkPatchTarget(root, patchFile, filename) {
    const { stdout } = await git(root, ['apply', '--numstat', '-z', '--', patchFile]);
    const stats = stdout.toString().split('\0');
    if (stats.length !== 2 || stats[1] !== '' || !/^\d+\t\d+\t/u.test(stats[0])
        || stats[0].split('\t')[2] !== filename) {
        throw new Error('Sandbox patch must modify exactly the proposed text file');
    }
}

async function readCheckout(root, filename) {
    const segments = filename.split('/');
    let diskPath = root;
    for (const [index, segment] of segments.entries()) {
        diskPath = path.join(diskPath, segment);
        const stat = await fs.lstat(diskPath).catch(error => {
            if (error.code === 'ENOENT') return null;
            throw error;
        });
        if (!stat) return null;
        const last = index === segments.length - 1;
        if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) {
            throw new Error('Patch checkout path contains a link or a non-regular component');
        }
        if (last) {
            if (stat.size > MAX_BASE) throw new Error('Checkout file differs from the reviewed base');
            return fs.readFile(diskPath);
        }
    }
}

async function sandboxConfiguration() {
    const file = path.join(bahulamHome(), 'factory', 'compiled-shell.json');
    const settings = JSON.parse(await fs.readFile(file, 'utf8'));
    if (typeof settings.composeFile !== 'string' || !path.isAbsolute(settings.composeFile)) {
        throw new Error('Configure an absolute OpenSandbox Compose file in ' + file);
    }
    const composeFile = await fs.realpath(settings.composeFile);
    return { composeFile, hash: sha256(await fs.readFile(composeFile)) };
}

export async function stageRepositoryPatch({ cwd, filename, content, configuration, task, definitionHash, runSandbox = runSandboxCommand }) {
    if (!task?.signal || !task.taskId || !digestPattern.test(definitionHash)) {
        throw new Error('Patch proposal requires an active compiled A2A task');
    }
    validatePath(filename);
    if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_CONTENT || content.includes('\0')) {
        throw new Error('Patch content must be UTF-8 text of at most ' + MAX_CONTENT + ' bytes');
    }
    const { signal } = task;
    const root = await gitRoot(cwd, signal);
    const revision = await readHead(root, signal);
    const base = await readBase(root, revision, filename, signal);
    const target = quoteShell('./' + filename);
    const command = [
        'set -eu',
        'target=' + target,
        'parent=$(dirname "$target"); while [ "$parent" != "." ]; do [ ! -L "$parent" ]; parent=$(dirname "$parent"); done',
        '[ ! -L "$target" ]',
        base === null ? '[ ! -e "$target" ]; old=/dev/null' : '[ -f "$target" ]; old="$target"',
        'proposed=$(mktemp); patch=$(mktemp)',
        "trap 'rm -f \"$proposed\" \"$patch\"' EXIT",
        'printf %s ' + quoteShell(Buffer.from(content).toString('base64')) + ' | base64 -d > "$proposed"',
        'diff -u --label ' + quoteShell(base === null ? '/dev/null' : 'a/' + filename)
            + ' --label ' + quoteShell('b/' + filename) + ' "$old" "$proposed" > "$patch" || [ "$?" -eq 1 ]',
        '[ -s "$patch" ] || exit 0',
        // Transport a single line because the wrapper does not preserve log line boundaries.
        'printf %s BAHULAM_PATCH:; base64 < "$patch" | tr -d ' + quoteShell('\\n'),
    ].join('\n');
    const evidence = await runSandbox({ cwd: root, composeFile: configuration.composeFile, command, signal });
    signal.throwIfAborted();
    if (evidence.status !== 'pass' || !evidence.sandbox_id || evidence.revision !== revision) {
        throw new Error('OpenSandbox did not produce a patch for the requested base revision');
    }
    const text = evidence.stdout_tail_16k;
    if (!text) throw new Error('The requested edit produced no patch');
    const frame = PATCH_FRAME.exec(text.trim());
    if (!frame) throw new Error('OpenSandbox returned an invalid patch frame');
    const bytes = Buffer.from(frame[1], 'base64');
    const oldLabel = base === null ? '/dev/null' : 'a/' + filename;
    if (bytes.length > MAX_PATCH || !bytes.toString('utf8').startsWith('--- ' + oldLabel + '\n+++ b/' + filename + '\n@@ ')) {
        throw new Error('OpenSandbox returned an invalid or oversized patch');
    }
    const id = randomUUID();
    const directory = path.join(await artifactRoot(root), id);
    await fs.mkdir(directory, { mode: 0o700 });
    const patchFile = path.join(directory, 'change.patch');
    const proposal = { id, path: filename, projectRoot: root, baseRevision: revision, patchHash: sha256(bytes),
        definitionHash, taskId: task.taskId, sandboxId: evidence.sandbox_id, stagedAt: new Date().toISOString(),
        ...(task.managedPatch && { managed: { dispatchRef: task.managedPatch.dispatchRef, rootId: task.managedPatch.rootId } }),
    };
    await fs.writeFile(patchFile, bytes, { flag: 'wx', mode: 0o600 });
    await checkPatchTarget(root, patchFile, filename);
    signal.throwIfAborted();
    await fs.writeFile(path.join(directory, 'proposal.json'), JSON.stringify(proposal, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (task.managedPatch) {
        checkedManagedPatch(proposal, await task.managedPatch.submit(proposal));
    }
    return proposal;
}

export async function inspectRepositoryPatch(cwd, id) {
    const { proposal, bytes } = await reviewPatch(await gitRoot(cwd), id);
    return { ...proposal, patch: bytes.toString('utf8') };
}

export function checkedManagedPatch(proposal, receipt) {
    const draft = receipt?.draft;
    if (!proposal.managed || !draft || draft.patch_id !== proposal.id || draft.patch_hash !== proposal.patchHash
        || draft.definition_hash !== proposal.definitionHash || draft.base_revision !== proposal.baseRevision
        || draft.path !== proposal.path || draft.dispatch_ref !== proposal.managed.dispatchRef
        || receipt.root_id !== proposal.managed.rootId || receipt.a2a_task_id !== proposal.taskId) {
        throw new Error('Control Plane receipt does not match this managed patch');
    }
    return receipt;
}

export async function approveRepositoryPatch(cwd, id, expectedHash, { getApproval } = {}) {
    const root = await gitRoot(cwd);
    const { proposal, directory, bytes } = await reviewPatch(root, id);
    if (expectedHash !== proposal.patchHash) throw new Error('Supply the exact reviewed patch SHA-256');
    let managedApproval;
    if (proposal.managed) {
        if (!getApproval) throw new Error('Managed patches require Control Plane owner approval');
        managedApproval = checkedManagedPatch(proposal, await getApproval(id));
        if (!managedApproval.approved_by || !managedApproval.approved_at) {
            throw new Error('Managed patch is awaiting Control Plane owner approval');
        }
    } else if (getApproval) throw new Error('Use local approve for a locally staged patch');
    if (await readHead(root) !== proposal.baseRevision) throw new Error('Git HEAD changed since the patch was proposed');
    const expected = await readBase(root, proposal.baseRevision, proposal.path);
    const current = await readCheckout(root, proposal.path);
    const { stdout: status } = await git(root, ['status', '--porcelain=v1', '--untracked-files=all', '--', proposal.path]);
    if (status.length || (expected === null ? current !== null : !current?.equals(expected))) {
        throw new Error('Checkout target differs from the reviewed base; request a new patch');
    }
    const snapshot = await fs.mkdtemp(path.join(directory, 'apply-'));
    const patchFile = path.join(snapshot, 'reviewed.patch');
    try {
        await fs.writeFile(patchFile, bytes, { flag: 'wx', mode: 0o600 });
        await git(root, ['apply', '--check', '--whitespace=nowarn', '--', patchFile]);
        const authorization = { ...proposal, approvedAt: managedApproval?.approved_at ?? new Date().toISOString(),
            operator: managedApproval?.approved_by ?? userInfo().username,
            ...(managedApproval && { runId: managedApproval.run_id }),
        };
        const approval = path.join(directory, 'approval.json');
        await fs.writeFile(approval, JSON.stringify(authorization, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
            .catch(error => {
                if (error.code === 'EEXIST') throw new Error('This proposal already has an approval record');
                throw error;
            });
        try {
            await git(root, ['apply', '--whitespace=nowarn', '--', patchFile]);
        } catch (error) {
            await fs.writeFile(path.join(directory, 'failed.json'), JSON.stringify({ failedAt: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
            throw error;
        }
        const result = { ...authorization, appliedAt: new Date().toISOString() };
        await fs.writeFile(path.join(directory, 'applied.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        return result;
    } finally {
        await fs.rm(patchFile, { force: true });
        await fs.rmdir(snapshot);
    }
}

export async function patchProvider(cwd) {
    const configuration = await sandboxConfiguration();
    const implementationHash = sha256(JSON.stringify([
        sha256(await fs.readFile(new URL(import.meta.url))), configuration,
    ]));
    return {
        entry: {
            id: PATCH_TOOL, provider: { id: 'builtin', version: '1' }, implementation: 'compiled/repository/propose_patch',
            implementationHash, permissions: ['sandbox:exec', 'repo:propose-patch'], enabled: true, allowed: true,
            inputSchema: {
                type: 'object', additionalProperties: false, required: ['path', 'content'],
                properties: { path: { type: 'string', minLength: 1, maxLength: 240 }, content: { type: 'string', maxLength: MAX_CONTENT } },
            },
        },
        handler: {
            tool: { description: 'Propose a text file edit in OpenSandbox. Returns a patch ID and hash for a human to approve. The checkout is not modified by this tool.' },
            async execute(args, _pin, task) {
                const selected = await sandboxConfiguration();
                if (selected.hash !== configuration.hash || selected.composeFile !== configuration.composeFile) {
                    throw new Error('OpenSandbox Compose changed after worker startup');
                }
                const result = await stageRepositoryPatch({
                    cwd, filename: args.path, content: args.content, configuration, task, definitionHash: task?.definitionHash,
                });
                return { success: true, output: { ...result, status: 'pending-approval' },
                    sandboxId: result.sandboxId, revision: result.baseRevision, patchId: result.id, patchHash: result.patchHash };
            },
        },
    };
}
