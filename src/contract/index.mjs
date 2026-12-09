/**
 * src/contract — emission-contract v1.0 writer + validator +
 * transcript.jsonl recorder (runtime-only `.bahulam/runs/<run-id>/`).
 *
 * Exposed to sibling shards (cli-loop in particular) per the partition
 * plan's shared_module_edges: consumption of this surface happens exactly
 * through the exports below; importers NEVER edit this module.
 */

export {
  finalizeRunArtifacts,
  writeEmissionContractAtomic,
  readEmissionContract,
  canonicalJson,
  payloadSha256,
} from './contract-writer.mjs';
export { SCHEMA, recordShapeNames, eventShapeNames } from './schema.mjs';
export {
  validateLine,
  validateTranscriptLines,
  validateContractDoc,
  parseTranscriptText,
} from './validator.mjs';
export { TranscriptWriter, readTranscriptLines } from './transcript-writer.mjs';
export {
  bahulamHomeDir,
  runsRootDir,
  runArtifactDir,
  runArtifactPaths,
  ensureRunArtifactDir,
} from './runs-dir.mjs';