import { execFile, spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const maxArchiveBytes = 32 * 1024 * 1024;
const maxResultBytes = 256 * 1024;

/** Stage the assigned root's pinned revision and execute only in OpenSandbox. */
export async function runSandboxCommand({ cwd, composeFile, command, signal }) {
    if (!command.trim() || command.length > 4096) throw new Error('Provide a sandbox command of 1–4096 characters.');
    const root = await realpath(cwd);
    const { stdout: gitRoot } = await run('git', ['rev-parse', '--show-toplevel'], { cwd: root, signal });
    if (await realpath(gitRoot.trim()) !== root) throw new Error('Sandbox execution requires a registered Git repository root.');
    const { stdout: hash } = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, signal });
    const revision = hash.trim();
    const { stdout: archive } = await run('git', ['archive', '--format=tar.gz', revision], {
        cwd: root, encoding: 'buffer', maxBuffer: maxArchiveBytes, signal,
    });

    const output = await runWrapper(path.resolve(composeFile), archive, command, signal);
    let result;
    try { result = JSON.parse(output); }
    catch { throw new Error('OpenSandbox returned an invalid execution result.'); }
    if (!result.sandbox_id || !Number.isInteger(result.exit_code)) {
        throw new Error('OpenSandbox returned no sandbox execution evidence.');
    }
    return { revision, ...result };
}

function runWrapper(composeFile, archive, command, signal) {
    const deadline = AbortSignal.timeout(180_000);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    return new Promise((resolve, reject) => {
        const child = spawn('docker', ['compose', '-f', composeFile, 'run', '--rm', '-T', '--no-deps',
            'wrapper', 'python', '-m', 'opensandbox_wrapper.workbench', '--', command],
        { signal: abort, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
        const chunks = [];
        let bytes = 0;
        child.stdin.on('error', () => {});
        child.stdout.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > maxResultBytes) {
                child.kill();
                reject(new Error('OpenSandbox execution output exceeded the limit.'));
                return;
            }
            chunks.push(chunk);
        });
        child.once('error', () => reject(new Error('OpenSandbox runner could not start or was interrupted.')));
        child.once('close', code => {
            if (code !== 0) reject(new Error('OpenSandbox execution unavailable or setup failed. Check the sandbox server and wrapper logs.'));
            else resolve(Buffer.concat(chunks).toString('utf8'));
        });
        child.stdin.end(archive);
    });
}
