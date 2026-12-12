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
    const command = String(args?.command || '').trim();
    if (!command) {
        return { success: false, output: 'Error: shell requires a command.', _tool: 'shell' };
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