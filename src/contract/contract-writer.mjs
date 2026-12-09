/**
 * Contract finalizer — writes the J record (emission-contract.json) and the
 * K transcript completion line under `.bahulam/runs/<run-id>/`
 * (interface-lock `artifact-convention/v1` + `emission-contract/v1.0`).
 *
 * Determinism (AC-13):
 *  - `canonicalJson` serializes with sorted keys and (',',':') separators —
 *    the same convention as the frozen interface lock's self-hash;
 *  - `payload_sha256` = sha256(canonicalJson(J with payload_sha256:'')) — a
 *    pure function of the J document content;
 *  - identical transcripts (byte-identical event sequences, AC-15) finalize
 *    to identical payload hashes.
 *
 * Schema validity (J self-validation):
 *  - `schema_valid:true` requires `validation_errors[]` from the pinned
 *    emission-contract v1.0 check over ALL pre-finalization transcript lines
 *    to be empty;
 *  - J/K completion lines are appended AFTER the J hash is fixed (no
 *    circularity: the hash covers the J document, never the J line's own
 *    hash field).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { runArtifactPaths, bahulamHomeDir } from './runs-dir.mjs';
import { validateTranscriptLines } from './validator.mjs';
import { readTranscriptLines } from './transcript-writer.mjs';

export function canonicalJson(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function payloadSha256(jDocWithBlankHash) {
  return crypto.createHash('sha256').update(canonicalJson(jDocWithBlankHash), 'utf8').digest('hex');
}

function displayPath(fsPath) {
  const home = bahulamHomeDir();
  const rel = path.relative(home, fsPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return path.join('.bahulam', rel).split(path.sep).join('/');
  }
  return fsPath.split(path.sep).join('/');
}

/**
 * Finalize a run's artifacts. Appends the K-completing J and K transcript
 * lines through the given EmissionCore (which redacts + bus-emits + writes),
 * closes the transcript, writes emission-contract.json atomically and
 * returns the J/K records plus the full-file validation result.
 *
 * @param {object} args
 * @param {string} args.runId
 * @param {import('../events/emission.mjs').EmissionCore} args.emissionCore
 * @param {import('./transcript-writer.mjs').TranscriptWriter} args.transcriptWriter
 * @param {string} [args.ts] fixed ISO timestamp (tests / replay determinism)
 */
export function finalizeRunArtifacts({ runId, emissionCore, transcriptWriter, ts }) {
  const paths = runArtifactPaths(runId);
  const tsNow = ts || new Date().toISOString();
  const sizeBefore = transcriptWriter.sizeBytes;

  const preLines = readTranscriptLines(transcriptWriter.path);
  const preValidation = validateTranscriptLines(preLines);
  const eventCount = preLines.length + 2;

  const blankHashDoc = {
    ts: tsNow,
    kind: 'J_contract',
    run_id: runId,
    file_path: displayPath(paths.emissionContractPath),
    schema_valid: preValidation.validation_errors.length === 0,
    validation_errors: preValidation.validation_errors,
    payload_sha256: '',
    event_count: eventCount,
  };
  const redactedDoc = emissionCore.redactor.deep(blankHashDoc);
  const hash = payloadSha256(redactedDoc);
  const j = { ...redactedDoc, payload_sha256: hash };

  emissionCore.contractJ(j);
  const jLineSize = Buffer.byteLength(JSON.stringify(j) + '\n', 'utf8');

  let k = { kind: 'K_transcript' };
  let sizeBytes = sizeBefore + jLineSize;
  for (let i = 0; i < 4; i += 1) {
    k = {
      ts: tsNow,
      kind: 'K_transcript',
      run_id: runId,
      transcript_path: displayPath(paths.transcriptPath),
      format: 'jsonl',
      event_count: eventCount,
      size_bytes: sizeBytes,
    };
    sizeBytes = sizeBefore + jLineSize + Buffer.byteLength(JSON.stringify(k) + '\n', 'utf8');
  }
  k = { ...k, size_bytes: sizeBytes };
  emissionCore.transcriptK(k);

  transcriptWriter.finalize();

  writeEmissionContractAtomic(paths.emissionContractPath, j);

  const fullValidation = validateTranscriptLines(readTranscriptLines(paths.transcriptPath));
  return { j, k, eventCount, fullValidation };
}

/**
 * Atomic contract write: tmp + rename inside the run dir (single-writer
 * finalization; rename is atomic on POSIX so concurrent readers never see a
 * partial J document).
 */
export function writeEmissionContractAtomic(contractPath, jDoc) {
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  const tmp = contractPath + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, canonicalJson(jDoc) + '\n', 'utf8');
  fs.renameSync(tmp, contractPath);
  return contractPath;
}

export function readEmissionContract(runId) {
  const { emissionContractPath } = runArtifactPaths(runId);
  return JSON.parse(fs.readFileSync(emissionContractPath, 'utf8'));
}

export { runArtifactPaths, ensureRunArtifactDir, bahulamHomeDir, runsRootDir } from './runs-dir.mjs';