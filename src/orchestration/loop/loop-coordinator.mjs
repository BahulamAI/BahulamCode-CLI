import path from 'node:path';
import { createSigintController } from './graceful-exit.mjs';
import { classifyFailure, routeFor } from './classifier.mjs';
import { createDepRecovery, createOomRecovery, AttemptBudgetExceeded } from './recovery.mjs';
import { createTeardownManager } from './teardown.mjs';
import { buildExecEvidence, buildCliSidedEvidence, buildErrorEvidence, F_STATUS_PASS } from './typed-status.mjs';
import {
  DEFAULTS, newRunId, newCallId, newMessageId, isoNow, exitCodeFor, assertTerminalReason,
} from './lifecycle.mjs';
import { computeKRecord, bytesOfEvents } from './transcript.mjs';

export const SANDSTAGE = Object.freeze({
  FLOW: 'flow',
  DEP_RETRY: 'dep-retry',
  OOM_RETRY: 'oom-retry',
});

export async function createLoopCoordinator({ adapters, opts = {} }) {
  const logger = adapters.logger ?? null;
  const clock = adapters.clock ?? (() => new Date());
  const maxAttempts = opts.maxAttempts ?? DEFAULTS.maxAttempts;
  const bumpToMemoryMib = opts.bumpToMemoryMib ?? DEFAULTS.bumpToMemoryMib;
  const cliDeadlineMs = opts.cliDeadlineMs ?? DEFAULTS.cliDeadlineMs;
  const storageMode = opts.storageMode ?? DEFAULTS.storageMode;
  const commandTimeoutMs = opts.commandTimeoutMs ?? DEFAULTS.commandTimeoutMs;

  let runId = null;
  let runDir = null;
  let transcriptPath = null;
  let user = null;
  let finalized = null;
  let currentBump = null;
  let attemptCounter = 0;
  let lastExitCode = null;
  let deadlineTimer = null;
  let flowMarker = SANDSTAGE.FLOW;
  let sigintController = null;

  const events = [];
  const stageLog = [];
  const teardown = adapters.teardown ?? createTeardownManager({ logger });
  const layer = adapters.emission ?? null;
  const canonical = layer?.canonical === true;
  try {
    adapters.bus?.subscribe?.(record => {
      if (record && !events.includes(record)) events.push(record);
    });
  } catch {}

  function push(record) {
    if (record && !events.includes(record)) events.push(record);
    return record;
  }

  function setStage(next, detail = {}) {
    stageLog.push({ stage: next, at: isoNow(clock()), ...detail });
    try { adapters.onStage?.(next, detail); } catch {}
    return detail;
  }

  function assertActive() {
    if (finalized) throw new Error(`run ${runId} already finalized`);
  }

  async function sendTask({ task, parentMessageId }) {
    if (!adapters.a2a?.sendTask) return { parent_message_id: parentMessageId, dispatched: false };
    const send = await adapters.a2a.sendTask({ task, runId, parentMessageId });
    const messageId = send?.message_id ?? (typeof send === 'string' ? send : parentMessageId);
    return { parent_message_id: messageId, dispatched: Boolean(send) };
  }

  async function ensureSandbox({ agentSlug, projectRoot }) {
    if (!adapters.sandbox?.ensureSandbox) {
      return { sandbox_id: null, agent_slug: agentSlug, reason: 'no sandbox adapter attached' };
    }
    return adapters.sandbox.ensureSandbox({ agentSlug, projectRoot, runId });
  }

  function emitUser(sysUser) {
    if (layer) return push(layer.user({ ts: sysUser.ts, run_id: sysUser.run_id, text: sysUser.text, source: sysUser.source }));
    const record = { ts: sysUser.ts, kind: 'USER', run_id: sysUser.run_id, text: sysUser.text, source: sysUser.source };
    try { adapters.bus?.emit?.(record); } catch {}
    return push(record);
  }

  async function execOnce({ task, agentSlug, sandboxId, parentMessageId, attempt, callId }) {
    if (!adapters.sandbox?.execTask) {
      return fallbackExec({
        task, agentSlug, sandboxId, parentMessageId, attempt, callId,
        cliStatus: 'not-run',
        reason: 'no sandbox adapter attached',
      });
    }
    const exec = await adapters.sandbox.execTask({
      task,
      command: task,
      agentSlug,
      sandboxId,
      callId,
      runId,
      parentMessageId,
      attempt,
      bumpToMemoryMib: currentBump,
      timeoutMs: commandTimeoutMs,
      onChunk: ({ channel, payload, tool_call_id, agent_id }) => {
        if (canonical || !layer) return;
        layer.outputChunk({
          channel: channel ?? 'stdout',
          run_id: runId,
          agent_id: agent_id ?? agentSlug,
          tool_call_id: tool_call_id ?? callId,
          payload: String(payload ?? '').slice(0, DEFAULTS.chunkMaxBytes),
        });
      },
    });
    if (exec?.mode === 'canonical' || exec?.canonical) {
      return {
        canonical: true,
        evidence: exec.evidence ?? null,
        infra_error: exec.infra_error === true,
        terminal_reason: exec.evidence?.terminal_reason ?? null,
        error: exec.error ?? exec.exec_error ?? null,
      };
    }
    if (exec?.wrapper_response) {
      return fallbackExec({
        task, agentSlug, sandboxId, parentMessageId, attempt, callId,
        wrapperResponse: exec.wrapper_response,
        infraOverride: exec.infra_error === true ? true : null,
      });
    }
    if (exec?.error || exec?.exec_error) {
      return fallbackExec({
        task, agentSlug, sandboxId, parentMessageId, attempt, callId,
        cliStatus: 'fail',
        reason: exec?.error?.message ?? exec?.exec_error?.message ?? 'sandbox exec infrastructure error',
      });
    }
    return fallbackExec({
      task, agentSlug, sandboxId, parentMessageId, attempt, callId,
      cliStatus: 'fail',
      reason: 'sandbox exec returned no wrapper-response evidence',
    });
  }

  function fallbackExec({ task, agentSlug, sandboxId, parentMessageId, attempt, callId, wrapperResponse = null, infraOverride = null, cliStatus = null, reason = '' }) {
    if (!layer) throw new Error('loop emission requires an emission layer for fallback exec');
    const startedAt = isoNow(clock());
    push(layer.toolCallStarted({
      ts: startedAt,
      call_id: callId,
      parent_message_id: parentMessageId,
      agent_slug: agentSlug,
      sandbox_id: sandboxId,
      command: task,
      timeout_ms: commandTimeoutMs,
    }));
    let evidence;
    let infra_error = infraOverride === true;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    if (wrapperResponse) {
      const built = buildExecEvidence({
        wrapperResponse,
        command: task,
        agentSlug,
        attempt,
        bumpToMemoryMib: currentBump,
        infraOverride: infraOverride === true ? true : null,
      });
      evidence = built.evidence;
      infra_error = built.infra_error;
      stdoutBytes = built.stdout_bytes;
      stderrBytes = built.stderr_bytes;
      stdoutTruncated = built.stdout_truncated;
      stderrTruncated = built.stderr_truncated;
    } else if (cliStatus === 'not-run' || cliStatus === 'unsupported') {
      const built = buildCliSidedEvidence({ status: cliStatus, attempt, bumpToMemoryMib: currentBump, reason });
      evidence = built.evidence;
    } else {
      const built = buildErrorEvidence({ message: reason, attempt, bumpToMemoryMib: currentBump });
      evidence = built.evidence;
      infra_error = true;
      stdoutBytes = built.stdout_bytes;
      stderrBytes = built.stderr_bytes;
    }
    const fRecord = push(layer.result({
      ts: startedAt,
      call_id: callId,
      parent_message_id: parentMessageId,
      agent_slug: agentSlug,
      sandbox_id: evidence.sandbox_id,
      command: task,
      started_at: startedAt,
      duration_ms: evidence.duration_ms,
      exit_code: evidence.exit_code,
      status: evidence.status,
      stdout_bytes: stdoutBytes,
      stderr_bytes: stderrBytes,
      stdout_truncated: stdoutTruncated,
      stderr_truncated: stderrTruncated,
      stdout_tail_16k: evidence.stdout_tail_16k,
      stderr_tail_16k: evidence.stderr_tail_16k,
      attempt: evidence.attempt,
      bump_to_memory_mib: evidence.bump_to_memory_mib,
    }));
    return { canonical: false, evidence, infra_error, fRecord, command: task, agent_slug: agentSlug };
  }

  async function destroySandboxes() {
    const destroyAll = adapters.sandbox?.destroyAll;
    if (!destroyAll) return null;
    try {
      const result = await destroyAll({ runId });
      return result ?? { destroyed: 0, total: 0 };
    } catch (error) {
      return { destroyed: 0, total: 0, error: error.message };
    }
  }

  async function finalize(terminalReason, detail = {}) {
    assertTerminalReason(terminalReason);
    if (finalized) return finalized;
    if (!runId) runId = newRunId();
    const taskSummary = user?.text ?? detail.task_summary ?? '';
    if (!user) {
      emitUser({ ts: isoNow(clock()), run_id: runId, text: taskSummary, source: detail.source ?? 'prompt' });
    }
    const destroyed = await destroySandboxes();
    push(layer
      ? layer.run({
        run_id: runId,
        terminal_reason: terminalReason,
        exit_code: detail.exit_code ?? lastExitCode,
        cli_deadline_ms: cliDeadlineMs,
        storage_mode: storageMode,
        task_summary: taskSummary,
      })
      : { ts: isoNow(clock()), kind: 'I_run', run_id: runId, terminal_reason: terminalReason, cli_deadline_ms: cliDeadlineMs, storage_mode: storageMode, task_summary: taskSummary });

    let canonicalMode = canonical && Boolean(adapters.contract?.finalize);
    if (layer && !canonicalMode) {
      const kBase = computeKRecord({ transcriptPath, events: [...events], sizeBytes: bytesOfEvents([...events]) });
      push(layer.transcriptK({
        ts: kBase.ts ?? isoNow(clock()),
        transcript_path: kBase.transcript_path,
        format: kBase.format,
        event_count: kBase.event_count,
        size_bytes: kBase.size_bytes,
      }));
    }

    let contractResult = null;
    let canonicalArtifacts = null;
    if (adapters.contract?.finalize) {
      try {
        contractResult = await adapters.contract.finalize({
          runId,
          runDir,
          events: [...events],
          transcriptPath,
          emission: canonicalMode ? { canonical: true } : null,
        });
        if (contractResult?.canonical === true) {
          canonicalArtifacts = contractResult;
        } else if (contractResult && !contractResult.error && contractResult.kind) {
          if (layer) push(layer.contractJ({
            ts: contractResult.ts ?? isoNow(clock()),
            file_path: contractResult.file_path,
            schema_valid: contractResult.schema_valid,
            validation_errors: contractResult.validation_errors,
            payload_sha256: contractResult.payload_sha256,
            event_count: contractResult.event_count,
          }));
          else push(contractResult);
        }
      } catch (error) {
        contractResult = { error: error.message };
      }
    }

    try { adapters.transcript?.close?.(); } catch {}

    const teardownEvidence = await teardownResult(terminalReason);
    finalized = {
      run_id: runId,
      terminal_reason: terminalReason,
      exit_code: detail.exit_code ?? lastExitCode,
      task_summary: taskSummary,
      run_dir: runDir,
      transcript_path: transcriptPath,
      event_count: events.length,
      events,
      contract: contractResult,
      teardown: teardownEvidence?.teardown ?? teardownEvidence ?? null,
      sandboxes_destroyed: destroyed,
      stages: [...stageLog],
    };
    return finalized;
  }

  async function teardownResult(reason) {
    try {
      return await teardown.teardown({ reason, runId, evidenceDir: runDir });
    } catch (error) {
      return { teardown: { error: error.message } };
    }
  }

  function armDeadline() {
    if (!cliDeadlineMs || cliDeadlineMs <= 0) return;
    deadlineTimer = setTimeout(() => {
      if (finalized) return;
      finalize('timeout_cli').then(() => {
        adapters.exit?.(exitCodeFor('timeout_cli'), finalized);
      }).catch(error => {
        adapters.exit?.(1, { error: error.message });
      });
    }, cliDeadlineMs);
  }

  function disarmDeadline() {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  }

  let abortRequested = false;
  let abortPromise = null;

  async function gracefulAbort() {
    abortRequested = true;
    if (abortPromise) return abortPromise;
    abortPromise = (async () => {
      disarmDeadline();
      try { await adapters.a2a?.cancelInFlight?.({ runId }); } catch {}
      try { await destroySandboxes(); } catch {}
      const result = await finalize('owner_abort');
      try { adapters.tui?.detach?.(); } catch {}
      try { sigintController?.reset(); } catch {}
      adapters.exit?.(exitCodeFor('owner_abort'), result);
      return result;
    })();
    return abortPromise;
  }

  async function run({ task, source = 'prompt', projectRoot = process.cwd(), agentSlug = 'worker' }) {
    assertActive();
    runId = opts.runId ?? adapters.runIdProvider?.() ?? newRunId();
    runDir = adapters.runsDir
      ? path.join(adapters.runsDir, runId)
      : path.join(process.cwd(), '.bahulam', 'runs', runId);
    transcriptPath = path.join(runDir, 'transcript.jsonl');
    if (adapters.transcript?.open) {
      try { adapters.transcript.open({ runDir, transcriptPath }); } catch (error) {
        if (logger?.warn) logger.warn(`transcript open failed: ${error.message}`);
      }
    }
    setStage('S1_preflight');
    if (adapters.preflight) {
      try {
        const preflight = await adapters.preflight({ projectRoot, runId });
        setStage('S1_preflight', { preflight: preflight?.ok === true ? 'ok' : 'done' });
      } catch (error) {
        throw error;
      }
    }

    user = emitUser({ ts: isoNow(clock()), run_id: runId, text: String(task ?? ''), source: assertUserSource(source) });
    setStage('S2_boot');
    if (adapters.serve?.start) {
      try {
        const started = await adapters.serve.start({ runId, projectRoot });
        setStage('S2_boot', { started: Array.isArray(started) ? started.length : 0 });
      } catch (error) {
        setStage('S2_boot', { error: error.message });
      }
    }

    setStage('S3_task_in');
    const parentMessageId = newMessageId();
    const sent = await sendTask({ task: String(task ?? ''), parentMessageId });

    setStage('S4_sandbox_attach');
    const attach = await ensureSandbox({ agentSlug, projectRoot });
    if (attach?.sandbox_id === null || attach?.attached === false) {
      const notRun = buildCliSidedEvidence({ status: 'not-run', attempt: 1, bumpToMemoryMib: null, reason: attach?.reason ?? 'no sandbox attached' });
      if (layer) {
        push(layer.result({
          ts: isoNow(clock()),
          call_id: newCallId(),
          parent_message_id: sent.parent_message_id,
          agent_slug: agentSlug,
          sandbox_id: null,
          command: String(task ?? ''),
          started_at: isoNow(clock()),
          duration_ms: 0,
          exit_code: null,
          status: 'not-run',
          stdout_bytes: 0,
          stderr_bytes: 0,
          stdout_truncated: false,
          stderr_truncated: false,
          stdout_tail_16k: '',
          stderr_tail_16k: '',
          attempt: 1,
          bump_to_memory_mib: null,
        }));
      }
      disarmDeadline();
      return finalize('success', { exit_code: null });
    }

    await executeLoop({
      task: String(task ?? ''),
      agentSlug,
      sandboxId: attach?.sandbox_id ?? null,
      parentMessageId: sent.parent_message_id,
    });

    disarmDeadline();
    return finalize('success', { exit_code: lastExitCode });
  }

  async function executeLoop({ task, agentSlug, sandboxId, parentMessageId }) {
    armDeadline();
    const depRecovery = createDepRecovery({
      logger,
      maxAttempts,
      emitRecord: (fields) => layer
        ? push(layer.depRecovery({
          call_id: fields.callId,
          parent_message_id: fields.parentMessageId,
          max_attempts: fields.maxAttempts,
          attempt: fields.attempt,
          duration_ms: fields.durationMs,
          depInstallChunk: fields.depInstallChunk,
        }))
        : push(rawRecord('G_dep_recovery', fields)),
      emitDepChunk: (fields) => layer
        ? push(layer.depChunk({ ts: fields.ts, call_id: fields.call_id, chunk: fields.chunk }))
        : push(rawRecord(null, fields)),
    });
    const oomRecovery = createOomRecovery({
      logger,
      bumpTargetMib: bumpToMemoryMib,
      evidenceDir: runDir,
      emitRecord: (fields) => layer
        ? push(layer.oom({
          call_id: fields.callId,
          parent_message_id: fields.parentMessageId,
          phase: fields.phase,
          evidence_path: fields.evidencePath,
        }))
        : push(rawRecord('H_oom', {
          call_id: fields.callId,
          parent_message_id: fields.parentMessageId,
          phase: fields.phase,
          bump_to_memory_mib: 1024,
          evidence_path: fields.evidencePath,
        })),
    });

    while (true) {
      if (finalized) return;
      attemptCounter += 1;
      const attempt = attemptCounter;
      const callId = newCallId();

      setStage(attemptCounter === 1 ? 'S5_execute' : flowMarker === SANDSTAGE.DEP_RETRY ? 'S7_install_retry' : 'S8_oom_recovery');
      const exec = await execOnce({ task, agentSlug, sandboxId, parentMessageId, attempt, callId });
      if (abortRequested) {
        await abortPromise;
        return;
      }
      const evidence = exec.evidence;
      const infraError = exec.infra_error === true
        || (evidence?.status === 'fail' && exec.terminal_reason === 'infra_error')
        || evidence?.terminal_reason === 'infra_error';
      lastExitCode = evidence?.exit_code ?? null;

      if (exec.canonical && !evidence) {
        const result = await finalize('infra_error', { exit_code: null });
        return result;
      }
      if (infraError) {
        const result = await finalize('infra_error', { exit_code: lastExitCode });
        return result;
      }
      if (evidence?.status === F_STATUS_PASS) {
        if (flowMarker === SANDSTAGE.OOM_RETRY) {
          oomRecovery.complete({ callId, parentMessageId });
        }
        return;
      }

      setStage('S6_classify');
      const classification = classifyFailure({
        exit_code: evidence?.exit_code ?? null,
        stderr_tail_16k: evidence?.stderr_tail_16k ?? '',
        stdout_tail_16k: evidence?.stdout_tail_16k ?? '',
      });
      setStage('S6_classify', { classification: { kind: classification.kind, route: routeFor(classification.kind) } });

      if (classification.kind === 'dependency') {
        flowMarker = SANDSTAGE.DEP_RETRY;
        try {
          await depRecovery.runInstall({
            callId,
            parentMessageId,
            agentSlug,
            sandboxId: evidence?.sandbox_id ?? sandboxId,
            attempt: attemptCounter,
            installDependencies: (params) => adapters.sandbox.installDependencies
              ? adapters.sandbox.installDependencies({ ...params, runId })
              : Promise.reject(new Error('no sandbox installer attached')),
          });
        } catch (error) {
          if (error instanceof AttemptBudgetExceeded) {
            const result = await finalize('capped_retries', { exit_code: lastExitCode });
            return result;
          }
          const result = await finalize('infra_error', { exit_code: lastExitCode });
          return result;
        }
        continue;
      }

      if (classification.kind === 'oom') {
        flowMarker = SANDSTAGE.OOM_RETRY;
        const outcome = await oomRecovery.handleDetected({
          callId,
          parentMessageId,
          evidence,
          sandbox: {
            bumpMemory: (params) => adapters.sandbox.bumpMemory
              ? adapters.sandbox.bumpMemory({ ...params, runId })
              : Promise.reject(new Error('no sandbox memory control attached')),
          },
        });
        if (outcome.terminal) {
          const result = await finalize(outcome.terminal, { exit_code: lastExitCode, evidence_path: outcome.evidence_path });
          return result;
        }
        currentBump = outcome.bump_to_memory_mib;
        continue;
      }

      const result = await finalize('success', { exit_code: lastExitCode });
      return result;
    }
  }

  function rawRecord(kind, fields) {
    const record = { ts: isoNow(clock()), ...fields };
    if (kind) record.kind = kind;
    try { adapters.bus?.emit?.(record); } catch {}
    return record;
  }

  function attachSigint({ exitFn, hardExitFn } = {}) {
    sigintController = createSigintController({
      windowMs: opts.abortHardExitWindowMs ?? DEFAULTS.abortHardExitWindowMs,
      onGracefulAbort: () => {
        gracefulAbort().catch(() => {
          (exitFn ?? ((code) => process.exit(code)))(1);
        });
      },
      onHardExit: () => {
        teardown.teardown({ reason: 'hard_exit', runId }).catch(() => {});
        (hardExitFn ?? ((code) => process.exit(code)))(1);
      },
    });
    return sigintController;
  }

  return {
    run,
    attachSigint,
    gracefulAbort,
    finalize,
    sigint: () => sigintController,
    getState: () => ({
      runId, runDir, transcriptPath, stage: stageLog[stageLog.length - 1]?.stage ?? null,
      events: [...events], finalized, attemptCounter, currentBump,
      lastExitCode, stages: [...stageLog],
    }),
  };
}

function assertUserSource(source) {
  if (!['prompt', 'arg', 'stdin'].includes(source)) {
    throw new Error(`Invalid USER source: ${String(source)}`);
  }
  return source;
}