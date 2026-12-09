import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { isoNow, attemptLabel } from './lifecycle.mjs';

export const OOM_PHASES = Object.freeze(['detected', 'bumping', 'retrying', 'recovered', 'fail_fast']);

export class AttemptBudgetExceeded extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'AttemptBudgetExceeded';
    this.detail = detail;
  }
}

export function createDepRecovery({ emitRecord, emitDepChunk, logger, maxAttempts }) {
  const installs = [];
  return {
    installs,
    isWithinBudget(attempt) {
      return attempt <= maxAttempts;
    },
    async runInstall({ callId, parentMessageId, agentSlug, sandboxId, attempt, installDependencies }) {
      if (!this.isWithinBudget(attempt)) {
        const error = new AttemptBudgetExceeded(
          `Dependency install budget exhausted (${attemptLabel(attempt, maxAttempts)}).`,
          { kind: 'G_dep_recovery', call_id: callId, parent_message_id: parentMessageId, max_attempts: maxAttempts, attempt },
        );
        throw error;
      }
      const startedAt = Date.now();
      let firstChunk = null;
      try {
        await installDependencies({
          callId,
          agentSlug,
          sandboxId,
          onChunk: (chunk) => {
            const safeChunk = String(chunk ?? '').slice(0, 8192);
            const ts = isoNow();
            if (!firstChunk) firstChunk = { ts, call_id: callId, chunk: safeChunk };
            emitDepChunk({ ts, call_id: callId, chunk: safeChunk });
            if (logger?.debug) logger.debug(`[dep] ${safeChunk.trim()}`);
          },
        });
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        emitRecord({ callId, parentMessageId, maxAttempts, attempt, durationMs, depInstallChunk: firstChunk });
        throw error;
      }
      const durationMs = Date.now() - startedAt;
      const record = emitRecord({ callId, parentMessageId, maxAttempts, attempt, durationMs, depInstallChunk: firstChunk });
      installs.push(record);
      return { installed: true, duration_ms: durationMs, record };
    },
  };
}

export function createOomRecovery({ emitRecord, logger, bumpTargetMib, evidenceDir }) {
  let bumpUsed = false;
  const phases = [];

  const emitH = (fields) => {
    const record = emitRecord(fields);
    phases.push(record);
    return record;
  };

  async function writeEvidence({ callId, evidence, bumpError = null }) {
    const payload = {
      documented_at: isoNow(),
      call_id: callId,
      failed_evidence: evidence ?? null,
      phases: (phases || []).map(record => ({
        phase: record.phase,
        ts: record.ts ?? null,
        bump_to_memory_mib: record.bump_to_memory_mib ?? null,
      })),
      bump_error: bumpError,
    };
    const evidencePath = path.join(evidenceDir, 'oom-evidence.json');
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(evidencePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    return evidencePath;
  }

  return {
    phases,
    get bumpInForce() {
      return bumpUsed;
    },
    async handleDetected({ callId, parentMessageId, evidence, sandbox }) {
      if (bumpUsed) {
        const evidencePath = await writeEvidence({ callId, evidence });
        emitH({ callId, parentMessageId, phase: 'fail_fast', evidencePath });
        return { terminal: 'fail_fast_oom', evidence_path: evidencePath };
      }
      emitH({ callId, parentMessageId, phase: 'detected' });
      emitH({ callId, parentMessageId, phase: 'bumping' });
      try {
        await sandbox.bumpMemory({ sandboxId: evidence?.sandbox_id ?? null, memoryMib: bumpTargetMib });
      } catch (error) {
        const evidencePath = await writeEvidence({ callId, evidence, bumpError: error.message });
        emitH({ callId, parentMessageId, phase: 'fail_fast', evidencePath });
        return { terminal: 'fail_fast_oom', evidence_path: evidencePath, bump_error: error.message };
      }
      bumpUsed = true;
      emitH({ callId, parentMessageId, phase: 'retrying' });
      return { bump_to_memory_mib: bumpTargetMib, terminal: null };
    },
    complete({ callId, parentMessageId }) {
      emitH({ callId, parentMessageId, phase: 'recovered' });
      return { recovered: true };
    },
    async failFast({ callId, parentMessageId, evidence }) {
      const evidencePath = await writeEvidence({ callId, evidence });
      emitH({ callId, parentMessageId, phase: 'fail_fast', evidencePath });
      return { terminal: 'fail_fast_oom', evidence_path: evidencePath };
    },
  };
}