# src/contract/ — emission-contract v1.0 writer + validator API

Owner shard: `cli-core` (this shard). Importing shard: `cli-loop` (run
lifecycle finalization / replay verification). Importers MUST NOT edit this
module. All imports go through `src/contract/index.mjs`:

```js
import {
  TranscriptWriter,          // concurrency-safe NDJSON transcript recorder
  finalizeRunArtifacts,      // J + K completion: closes the run's artifacts
  validateLine,
  validateTranscriptLines,
  validateContractDoc,
  runArtifactPaths,          // .bahulam/runs/<run-id>/ resolution
  canonicalJson,
} from '../contract/index.mjs';
```

## Runtime-only artifacts (`artifact-convention/v1`)

- root: `BAHULAM_HOME` or `~/.bahulam`; per run: `.bahulam/runs/<run-id>/`
- `transcript.jsonl` — single NDJSON line per record/event (per-line flush)
- `emission-contract.json` — the J record, canonical JSON (sorted keys,
  `(',', ':')` separators), written atomically (tmp + rename)
- NEVER repo files; replay fixtures are written by the case from recorded
  runs.

## TranscriptWriter

- `new TranscriptWriter(transcriptPath)` — mkdir -p + `O_APPEND` fd
- `.write(record)` — ONE JSON line per `fs.writeSync` (lines never
  interleave; per-line flush), returns new `size_bytes`
- `.finalize()` — fsync + close; then `toKRecordFields(ts)` yields
  `{ts, kind:'K_transcript', transcript_path, format:'jsonl', event_count,
  size_bytes}` (session counters)
- `.eventCount`, `.sizeBytes`, `.path`, `.closed`

## finalizeRunArtifacts({runId, emissionCore, transcriptWriter, ts?})

Runs the deterministic J/K completion:

1. validate every pre-finalization transcript line against the pinned v1.0
   schema → `validation_errors` (deterministic order);
2. build the J doc, `payload_sha256` = sha256 of `canonicalJson(J with
   payload_sha256:'')` — pure function, no circularity (AC-13);
3. append J + K lines through the emission core (bus + transcript, redacted);
4. K `size_bytes` = final on-disk byte size (fixpoint);
5. fsync/close the transcript; write `emission-contract.json` atomically;
6. return `{j, k, eventCount, fullValidation}` — fullValidation covers the
   complete transcript incl. the J/K completion lines.

## Validator

- `validateLine(line, index)` → `{kind, errors[]}` — one JSONL line;
  kind-less `tool-call.started` / `dep.install_output_chunk` lines are
  discriminated by field shape; `kind: "orchestrator"|"repository"` lines
  validate as `B_registry_row` (registry-row/v1 base_row_shape);
  `kind: "output_chunk"` lines validate as the chunk-channel/v1 wire
  envelope.
- `validateTranscriptLines(lines)` → `{event_count, validation_errors}` —
  errors sorted deterministically.
- `validateContractDoc(doc)` → `{schema_valid, validation_errors}` — the
  emission-contract.json J document.
- `parseTranscriptText(text)` → line objects (`{parse_error:true}`
  placeholders preserved for deterministic error reporting).

## Pinned constants (match emission defaults)

`ttl_seconds = 600` · `bump_to_memory_mib = 1024` · `cli_deadline_ms =
180000` · `storage_mode = in_memory` · `image = python:3.11-slim` ·
`format = jsonl` · `flush = line` · `D_a2a_message.payload_json ≤ 4KiB`.