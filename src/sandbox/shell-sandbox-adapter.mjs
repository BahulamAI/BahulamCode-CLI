/**
 * Shell-in-sandbox adapter: routes a model-driven `shell` tool call through the
 * OpenSandbox wrapper instead of the host, then maps the typed exec evidence
 * back to the agent tool-result contract the LocalAgent loop expects.
 *
 * This is the M1 increment: ONLY the `shell` tool is routed (read_file /
 * list_files / search_code stay host-based until M2). The sandbox provides
 * execution isolation; the rest of the shell pipeline (safety classification,
 * output filtering) is intentionally bypassed here because it is host-specific
 * and the container is the isolation boundary. See sandbox-wiring-plan/05.
 */
import path from 'node:path';
import { runSandboxCommand as _runSandboxCommand } from '../factory/sandbox-execution.mjs';

/**
 * @param {object} args      normalized shell tool args ({command, cwd, ...})
 * @param {object} sandbox   {manager, composeFile, cwd, agentId, agentSlug}
 * @param {object} [deps]
 * @param {function} [deps.runSandboxCommand]  injectable for tests
 * @param {AbortSignal} [deps.signal]          forwarded to the docker run
 * @returns {Promise<{success:boolean, output:string, exit_code?:number, _tool:string}>}
 */
export async function runShellInSandbox(args, sandbox, deps = {}) {
    const runSandbox = deps.runSandboxCommand || _runSandboxCommand;
    let command = String(args?.command || '').trim();
    if (!command) {
        return { success: false, output: 'Error: shell requires a command.', _tool: 'shell' };
    }
    if (args?.cwd) {
        const relCwd = toRepoRelative(String(args.cwd), sandbox.cwd);
        if (relCwd === null) return { success: false, output: 'Error: shell cwd is outside the repository.', _tool: 'shell' };
        if (relCwd !== '.') command = `cd ${sandboxPath(relCwd)} && ${command}`;
    }

    try {
        const evidence = await runSandbox({
            cwd: sandbox.cwd,
            composeFile: sandbox.composeFile,
            command,
            signal: deps.signal,
            manager: sandbox.manager,
            agentId: sandbox.agentId,
            agentSlug: sandbox.agentSlug,
        });
        return mapEvidenceToToolResult(evidence);
    } catch (err) {
        return { success: false, output: `Sandbox error: ${err?.message || err}`, _tool: 'shell' };
    }
}

/**
 * Map the typed sandbox evidence ({status: pass|fail|not-run|unsupported,
 * exit_code, stdout_tail_16k, stderr_tail_16k}) to the agent tool-result
 * contract ({success, output, exit_code, _tool}).
 * @param {object} evidence
 */
export function mapEvidenceToToolResult(evidence = {}) {
    const stdout = String(evidence.stdout_tail_16k ?? '').trim();
    const stderr = String(evidence.stderr_tail_16k ?? '').trim();

    if (evidence.status === 'pass') {
        return {
            success: true,
            output: stdout || '(no output)',
            exit_code: Number.isInteger(evidence.exit_code) ? evidence.exit_code : 0,
            _tool: 'shell',
        };
    }

    if (evidence.status === 'fail') {
        const code = Number.isInteger(evidence.exit_code) ? evidence.exit_code : 1;
        return {
            success: false,
            output: ['Exit code: ' + code, stdout, stderr].filter(Boolean).join('\n'),
            exit_code: code,
            _tool: 'shell',
        };
    }

    return {
        success: false,
        output: `Sandbox error: command did not run (${evidence.status || 'unknown status'})`,
        _tool: 'shell',
    };
}

// ── M2: read_file / list_files / search_code through the sandbox ──────────

/** POSIX single-quote a value for a shell command. */
export function quoteShell(value) {
    return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Normalize a (host-absolute or repo-relative) path to a path relative to the
 * repository root, matching the sandbox's own cwd (`/workspace/repo`). Returns
 * `null` when the path resolves outside the repo (not part of the git archive).
 */
export function toRepoRelative(p, repoRoot) {
    const rootAbs = path.resolve(repoRoot);
    const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(rootAbs, p);
    const rel = path.relative(rootAbs, abs);
    if (rel === '') return '.';
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return rel;
}

function sandboxPath(rel) {
    return quoteShell(rel === '.' ? '.' : `./${rel}`);
}

/** Run a read-only shell command in the sandbox and map evidence -> tool result. */
async function runSandboxReadCommand(command, sandbox, deps, toolName) {
    const runSandbox = deps.runSandboxCommand || _runSandboxCommand;
    try {
        const evidence = await runSandbox({
            cwd: sandbox.cwd,
            composeFile: sandbox.composeFile,
            command,
            signal: deps.signal,
            manager: sandbox.manager,
            agentId: sandbox.agentId,
            agentSlug: sandbox.agentSlug,
        });
        const mapped = mapEvidenceToToolResult(evidence);
        mapped._tool = toolName;
        if (toolName === 'read_file' && mapped.success) {
            mapped.content = String(evidence.stdout_tail_16k ?? '');
            mapped._output_type = 'file_content';
            mapped._total_lines = mapped.content ? mapped.content.split('\n').length : 0;
        }
        return mapped;
    } catch (err) {
        return { success: false, output: `Sandbox error: ${err?.message || err}`, _tool: toolName };
    }
}

/** read_file -> `cat <rel>` (or `sed`/`tail` for a range). */
export async function runReadInSandbox(args, sandbox, deps = {}) {
    const filePath = String(args?.file_path || args?.path || '').trim();
    if (!filePath) return { success: false, output: 'Error: file_path is required', _tool: 'read_file' };
    const rel = toRepoRelative(filePath, sandbox.cwd);
    if (rel === null) return { success: false, output: `Error: File not found (outside repository): ${filePath}`, _tool: 'read_file' };

    const start = Number(args?.start_line ?? args?.offset ?? 1);
    const end = Number(args?.end_line ?? 0);
    const limit = Number(args?.limit ?? 0);
    if (![start, end, limit].every(Number.isSafeInteger) || start < 1 || end < 0 || limit < 0 || (end > 0 && end < start)) {
        return { success: false, output: 'Error: invalid line range', _tool: 'read_file' };
    }

    let command;
    if (end > 0 || limit > 0) {
        const last = end > 0 ? end : start + limit - 1;
        if (!Number.isSafeInteger(last)) return { success: false, output: 'Error: invalid line range', _tool: 'read_file' };
        command = `sed -n '${start},${last}p' ${sandboxPath(rel)}`;
    } else if (start > 1) {
        command = `tail -n +${start} ${sandboxPath(rel)}`;
    } else {
        command = `cat ${sandboxPath(rel)}`;
    }

    const result = await runSandboxReadCommand(command, sandbox, deps, 'read_file');
    if (result.success) result.relative_path = rel;
    if (result.success && result.output === '(no output)') {
        result.output = '[File exists but is empty]';
    }
    return result;
}

/** list_files -> `find <rel> -type f`. */
export async function runListInSandbox(args, sandbox, deps = {}) {
    const dir = String(args?.path || '.').trim() || '.';
    const rel = toRepoRelative(dir, sandbox.cwd);
    if (rel === null) return { success: false, output: `Error: Directory not found: ${dir}`, _tool: 'list_files' };
    const command = `find ${sandboxPath(rel)} -type f -not -path '*/node_modules/*' -not -path '*/.git/*' | head -300`;
    const result = await runSandboxReadCommand(command, sandbox, deps, 'list_files');
    if (result.success && result.output === '(no output)') result.output = 'No matches found.';
    if (result.success) {
        result.files = result.output === 'No matches found.' ? [] : result.output.split('\n').filter(Boolean).map(file => file.replace(/^\.\//, ''));
        if (result.files.length) result.output = result.files.join('\n');
    }
    return result;
}

/** search_code -> `grep -rnE <pattern> <rel>`. */
export async function runSearchInSandbox(args, sandbox, deps = {}) {
    const pattern = String(args?.query || args?.pattern || '').trim();
    if (!pattern) return { success: false, output: 'Error: pattern is required', _tool: 'search_code' };
    const dir = String(args?.path || '.').trim() || '.';
    const rel = toRepoRelative(dir, sandbox.cwd);
    if (rel === null) return { success: false, output: `Error: path not found: ${dir}`, _tool: 'search_code' };
    const command = `grep -rnE -- ${quoteShell(pattern)} ${sandboxPath(rel)} 2>/dev/null | head -300`;
    const result = await runSandboxReadCommand(command, sandbox, deps, 'search_code');
    if (result.success && result.output === '(no output)') result.output = 'No matches found.';
    if (result.success) {
        result.output = result.output.replace(/^\.\//gm, '');
        result._method = result.output === 'No matches found.' ? 'none' : 'rg';
    }
    return result;
}
