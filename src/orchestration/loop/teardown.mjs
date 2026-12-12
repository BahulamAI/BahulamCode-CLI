import { spawn } from 'node:child_process';
import path from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import { isoNow } from './lifecycle.mjs';

const COMPOSE_DOWN_GRACE_MS = 15000;
const SERVE_TERM_GRACE_MS = 500;

export function createTeardownManager({ composeFile = null, execCompose = null, killPid = defaultKillPid, logger = null, termGraceMs = SERVE_TERM_GRACE_MS } = {}) {
  const state = {
    composeFile,
    serveProcesses: [],
    completed: false,
    evidence: null,
  };

  const composeDown = execCompose ?? defaultComposeDown;

  function registerServeProcess(handle, meta = {}) {
    const entry = {
      pid: handle?.pid ?? null,
      meta: { runId: null, port: null, agent: null, ...meta },
      termOk: null,
      killOk: null,
      error: null,
    };
    state.serveProcesses.push(entry);
    return entry;
  }

  function registerCompose({ composeFile: file }) {
    state.composeFile = state.composeFile || file;
  }

  async function teardown({ reason = 'success', runId = null, evidenceDir = null, cwd = process.cwd() } = {}) {
    if (state.completed) return state.evidence;
    const startedAt = Date.now();
    const serve = await killServeProcesses(state.serveProcesses, {
      killPid,
      termGraceMs: termGraceMs ?? SERVE_TERM_GRACE_MS,
      currentPid: process.pid,
      logger,
    });
    const compose = state.composeFile
      ? await composeDownRun({ composeFile: state.composeFile, cwd, execCompose: composeDown, logger })
      : { attempted: false, ok: true, skipped: true };
    const evidence = {
      teardown: {
        at: isoNow(),
        duration_ms: Date.now() - startedAt,
        reason,
        run_id: runId,
        compose: {
          attempted: compose.attempted,
          down: compose.ok,
          skipped: compose.skipped === true,
          exit_code: compose.exitCode ?? null,
          error: compose.error ?? null,
        },
        serves: serve.map(entry => ({
          pid: entry.pid,
          meta: entry.meta ?? {},
          term_ok: entry.termOk,
          kill_ok: entry.killOk,
          error: entry.error ?? null,
        })),
        serves_total: serve.length,
        serves_killed: serve.filter(entry => entry.termOk || entry.killOk).length,
      },
    };
    state.evidence = evidence;
    state.completed = true;
    if (evidenceDir) {
      try {
        await mkdir(evidenceDir, { recursive: true });
        await writeFile(path.join(evidenceDir, 'teardown-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
        evidence.teardown.evidence_path = path.join(evidenceDir, 'teardown-evidence.json');
      } catch (error) {
        evidence.teardown.evidence_write_error = error.message;
      }
    }
    if (logger?.info) {
      logger.info(`[teardown] compose_down=${evidence.teardown.compose.down} serves_total=${evidence.teardown.serves_total} serves_killed=${evidence.teardown.serves_killed}`);
    }
    return evidence;
  }

  return { state, registerServeProcess, registerCompose, teardown };
}

async function killServeProcesses(entries, { killPid: killPidFn = defaultKillPid, termGraceMs, currentPid, logger } = {}) {
  for (const entry of entries) {
    const pid = entry.pid;
    if (!pid || pid === currentPid) {
      entry.error = !pid ? 'no pid recorded' : 'refused: own pid';
      continue;
    }
    entry.termOk = false;
    try {
      await killPidFn(pid, 'SIGTERM');
      entry.termOk = true;
    } catch (error) {
      entry.error = String(error.message || error);
      if (logger?.warn) logger.warn(`[teardown] SIGTERM ${pid} failed: ${entry.error}`);
    }
  }
  if (termGraceMs > 0 && entries.some(entry => entry.pid && !entry.termOk)) {
    await new Promise(resolve => setTimeout(resolve, termGraceMs));
  }
  for (const entry of entries) {
    if (!entry.pid || entry.killOk !== null) continue;
    if (!entry.termOk) {
      try {
        await killPidFn(entry.pid, 'SIGKILL');
        entry.killOk = true;
      } catch (error) {
        entry.killOk = false;
        entry.error = entry.error || String(error.message || error);
      }
    } else {
      entry.killOk = false;
    }
  }
  return entries;
}

function defaultKillPid(pid, signal) {
  return new Promise((resolve, reject) => {
    try {
      process.kill(pid, signal);
      resolve(true);
    } catch (error) {
      if (error.code === 'ESRCH') resolve(true);
      else reject(error);
    }
  });
}

function defaultComposeDown({ composeFile, cwd, signal }) {
  return new Promise((resolve) => {
    const args = ['compose', '-f', composeFile, '--profile', 'workstation', 'down', '--remove-orphans'];
    const child = spawn('docker', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      signal,
      timeout: COMPOSE_DOWN_GRACE_MS,
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('error', error => {
      resolve({ attempted: true, ok: false, error: error.message, exitCode: null });
    });
    child.once('close', code => {
      resolve({ attempted: true, ok: code === 0, error: code === 0 ? null : stderr.trim().slice(0, 512) || `exit ${code}`, exitCode: code });
    });
  });
}

async function composeDownRun({ composeFile, cwd, execCompose, logger }) {
  try {
    return await execCompose({ composeFile, cwd });
  } catch (error) {
    if (logger?.warn) logger.warn(`[teardown] compose down failed: ${error.message}`);
    return { attempted: true, ok: false, error: error.message, exitCode: null };
  }
}