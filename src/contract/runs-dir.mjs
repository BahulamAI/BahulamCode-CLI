/**
 * `.bahulam/runs/<run-id>/` convention (interface-lock `artifact-convention/v1`).
 *
 * Runtime-only artifacts — NEVER repo files, never tracked in the cli
 * worktree. The root resolves at CALL time (not import time) so tests and
 * callers can point BAHULAM_HOME at a sandbox directory.
 *
 * Files:
 *  - emission-contract.json  (J record; emission-contract v1.0 schema-pinned)
 *  - transcript.jsonl        (NDJSON event transcript; bahulam replay input)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

export function bahulamHomeDir() {
  if (process.env.BAHULAM_HOME) return process.env.BAHULAM_HOME;
  return path.join(os.homedir(), '.bahulam');
}

export function runsRootDir() {
  return path.join(bahulamHomeDir(), 'runs');
}

export function runArtifactDir(runId) {
  return path.join(runsRootDir(), runId);
}

export function runArtifactPaths(runId) {
  const dir = runArtifactDir(runId);
  return {
    dir,
    emissionContractPath: path.join(dir, 'emission-contract.json'),
    transcriptPath: path.join(dir, 'transcript.jsonl'),
  };
}

export function ensureRunArtifactDir(runId) {
  const { dir } = runArtifactPaths(runId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}