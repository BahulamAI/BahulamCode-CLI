import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { bahulamHome } from '../core/paths.mjs';
import { runSandboxCommand } from '../factory/sandbox-execution.mjs';
import { mapEvidenceToToolResult } from '../sandbox/shell-sandbox-adapter.mjs';

const exec = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const LIMIT = 64 * 1024;
const text = { type: 'string', minLength: 1, maxLength: 4096 };
const repositoryToolIds = new Set(['builtin.list_files', 'builtin.search_code', 'builtin.repo_write_file', 'builtin.shell', 'builtin.remote_trigger']);
const writeIds = new Set(['builtin.write_file', 'builtin.repo_write_file', 'builtin.shell']);
const excludes = ['.git', '.bahulam', '.env', '.env.*'];
const excludedPath = /^(?:\.git|\.bahulam|\.env(?:\..*)?)$/iu;
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

export function validateRepositoryPolicy(definition) {
    const { execution, tools, delegation } = definition;
    if (execution.access !== 'read-write' && tools.allow.some(id => writeIds.has(id))) {
        throw new Error('Compiled write and shell tools require a read-write execution scope');
    }
    if (tools.allow.includes('builtin.remote_trigger') && (!delegation?.allowed || execution.kind !== 'a2a')) {
        throw new Error('Compiled RemoteTrigger requires an A2A profile with delegation allowed');
    }
    if (execution.kind !== 'a2a' && tools.allow.some(id => repositoryToolIds.has(id))) {
        throw new Error('Repository worker tools require an A2A execution profile');
    }
}

// Walk each component without accepting a symlink/junction as part of the write
// or search path. The profile and its repository must be operator-controlled.
async function repositoryPath(root, name, { createParents = false } = {}) {
    if (path.isAbsolute(name) || /[:\0]/u.test(name)) throw new Error('Expected a relative repository path');
    const parts = name.split(/[\\/]/u).filter(part => part && part !== '.');
    if (parts.some(part => part === '..')) throw new Error('Path is outside the compiled repository root');
    if (parts.some(part => excludedPath.test(part) || (process.platform === 'win32' && (/[ .]$/u.test(part) || windowsDevice.test(part))))) {
        throw new Error('Path is excluded from compiled repository operations');
    }
    if (createParents && !parts.length) throw new Error('Expected a repository file path');
    let current = root;
    for (const [index, part] of parts.entries()) {
        current = path.join(current, part);
        const last = index === parts.length - 1;
        let stat = await fs.lstat(current).catch(error => {
            if (createParents && error.code === 'ENOENT') return null;
            throw error;
        });
        if (!stat && !last) {
            await fs.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
            stat = await fs.lstat(current);
        }
        if (stat?.isSymbolicLink() || (stat && !last && !stat.isDirectory())
            || (stat && last && createParents && !stat.isFile())) {
            throw new Error('Expected a regular path inside the compiled repository');
        }
    }
    return current;
}

async function writeRepoFile(root, { path: name, content }) {
    if (Buffer.byteLength(content) > LIMIT || content.includes('\0')) throw new Error('Expected bounded UTF-8 text');
    const target = await repositoryPath(root, name, { createParents: true });
    const temporary = path.join(path.dirname(target), '.bahulam-write-' + randomUUID());
    await fs.writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    try {
        // Replace the directory entry so overwriting a hard link cannot modify its other targets.
        await fs.rename(temporary, target);
    } finally {
        await fs.rm(temporary, { force: true });
    }
    return { success: true, output: 'Wrote ' + path.relative(root, target).split(path.sep).join('/') };
}

async function inspectRepo(root, args, search, signal) {
    const target = await repositoryPath(root, args.path || '.');
    const flags = ['--no-config', '--hidden', '--color', 'never'];
    if (args.include) flags.push('--glob', args.include);
    if (search) flags.push('--line-number', '--with-filename', '--max-count', '100', '-e', args.pattern);
    else {
        flags.push('--files');
        if (args.pattern) flags.push('--glob', args.pattern);
    }
    for (const ignore of excludes) flags.push('--iglob', '!' + ignore);
    // Resolve the user-supplied path independently of ripgrep's option parser.
    flags.push('--', './' + (path.relative(root, target).split(path.sep).join('/') || '.'));
    try {
        const { stdout } = await exec('rg', flags, { cwd: root, timeout: 5000, maxBuffer: LIMIT, signal, windowsHide: true });
        return { success: true, output: stdout.trimEnd() };
    } catch (error) {
        if (error.code === 1) return { success: true, output: 'No matches.' };
        throw new Error(error.code === 'ENOENT' ? 'Ripgrep (rg) is required for compiled repository list and search.'
            : 'Repository listing or search failed or exceeded its limits.');
    }
}

async function shellBinding() {
    const config = path.join(bahulamHome(), 'factory', 'compiled-shell.json');
    const settings = JSON.parse(await fs.readFile(config, 'utf8').catch(error => {
        if (error.code === 'ENOENT') throw new Error('Configure the operator-approved OpenSandbox Compose file in ' + config);
        throw error;
    }));
    if (typeof settings.composeFile !== 'string' || !path.isAbsolute(settings.composeFile)) {
        throw new Error('Compiled shell requires an absolute OpenSandbox Compose file path');
    }
    const composeFile = await fs.realpath(settings.composeFile);
    const composeHash = hash(await fs.readFile(composeFile));
    return { composeFile, composeHash };
}

export async function repositoryToolProviders(approvedIds, cwd) {
    const requested = approvedIds.filter(id => repositoryToolIds.has(id));
    if (!requested.length) return { tools: [], handlers: new Map() };
    const root = await fs.realpath(cwd);
    const implementation = hash(await fs.readFile(new URL(import.meta.url)));
    const tools = [];
    const handlers = new Map();
    function add(name, description, properties, required, permissions, execute, configuration) {
        const id = 'builtin.' + name;
        if (!requested.includes(id)) return;
        tools.push({ id, provider: { id: 'builtin', version: '1' }, implementation: 'compiled/repository/' + name,
            implementationHash: configuration ? hash(JSON.stringify([implementation, configuration])) : implementation,
            inputSchema: { type: 'object', additionalProperties: false, properties, required },
            permissions, allowed: true, enabled: true });
        handlers.set(id, { tool: { description }, execute });
    }
    add('list_files', 'List files inside the assigned repository using an optional glob.',
        { path: text, pattern: text }, [], ['repo:read'], (args, _pin, task) => inspectRepo(root, args, false, task?.signal));
    add('search_code', 'Search text in the assigned repository with a regular expression.',
        { path: text, include: text, pattern: text }, ['pattern'], ['repo:read'], (args, _pin, task) => inspectRepo(root, args, true, task?.signal));
    add('repo_write_file', 'Create or replace a text file inside the assigned repository.',
        { path: text, content: { type: 'string', maxLength: LIMIT } }, ['path', 'content'], ['repo:write'], args => writeRepoFile(root, args));
    add('remote_trigger', 'RemoteTrigger sends a text task to another registered Local Workbench repository worker.',
        { endpoint: text, task: text, protocol: { type: 'string', enum: ['a2a'] } }, ['endpoint', 'task'], ['a2a:registered-local-worker'], async (args, _pin, task) => {
            if (!task?.delegate) throw new Error('RemoteTrigger requires an active A2A Workbench task');
            return task.delegate(args);
        });
    if (requested.includes('builtin.shell')) {
        const configuration = await shellBinding();
        add('shell', 'Run one non-interactive command in OpenSandbox against the assigned repository git HEAD.',
            { command: text }, ['command'], ['sandbox:exec'], async ({ command }, _pin, task) => {
                if (!task?.signal) throw new Error('Compiled shell requires an active A2A Workbench task');
                const current = await shellBinding();
                if (current.composeHash !== configuration.composeHash || current.composeFile !== configuration.composeFile) {
                    throw new Error('OpenSandbox Compose changed after worker startup');
                }
                const evidence = await runSandboxCommand({ cwd: root, composeFile: current.composeFile, command, signal: task.signal });
                return { ...mapEvidenceToToolResult(evidence), sandboxId: evidence.sandbox_id, revision: evidence.revision };
            }, configuration);
    }
    return { tools, handlers };
}
