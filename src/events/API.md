# src/events/ — cli emission core API

Owner shard: `cli-core` (this shard). Importing shards (`cli-sandbox`,
`cli-loop`, `cli-tui`) MUST NOT edit this module. All imports go through
`src/events/index.mjs`:

```js
import {
  EventBus,           // typed in-process bus
  EmissionCore,       // central emitter: records A-K + USER + events
  Redactor,           // AC-B5 credential-redaction filter
  defaultRedactor,
} from '../events/index.mjs';
```

## Reference surface (from the frozen interface lock, sha256 5eb79164…)

### EmissionCore

Construct once per run (optional args: `bus`, `redactor`, `transcriptWriter` —
the transcript writer instance comes from `src/contract/transcript-writer.mjs`;
when attached, every emission is appended to transcript.jsonl with per-line
flush). Every method returns the emitted (redacted) record object.

| method | fields | kind |
|---|---|---|
| `init({ts?,probe_url?,probe_http_status?,peer_token_issued?,agents_started_count?,agents_total_count?})` | GAP-01 | `A_init` |
| `registryRow({ts?,id,kind,agent_slug,agent_card_url,runtime,transport,root_kind,access,sandbox_id,project_root?,project_hash?,host_pid?,started_at?,health_last_verified?})` | GAP-02; `kind` = `orchestrator\|repository` (registry-row/v1 base_row_shape) | `B_registry_row` |
| `agentCard({ts?,skills:[{id,name,tags?}],capabilities})` | GAP-13 | `C_agent_card` |
| `a2aMessage({ts?,message_id?,response_to_message_id?,from_agent?,to_agent?,payload_json?})` | GAP-09; payload_json ≤4KiB | `D_a2a_message` |
| `sandbox({ts?,active_call_id?,active_command_summary?,active_since_ts?,ttl_seconds,image,cpu,memory_mib})` | GAP-05; ttl default 600 | `E_sandbox` |
| `result({ts?,call_id,parent_message_id,agent_slug,sandbox_id,command,started_at,duration_ms,exit_code?,status,stdout_bytes,stderr_bytes,stdout_truncated,stderr_truncated,stdout_tail_16k,stderr_tail_16k,attempt,bump_to_memory_mib})` | GAP-04; `status` ∈ `pass\|fail\|not-run\|unsupported` | `F_result` |
| `depRecovery({ts?,call_id,parent_message_id,max_attempts,attempt,duration_ms?,chunk?})` | GAP-07; `chunk` = `{ts,call_id,chunk}` nested `dep.install_output_chunk` | `G_dep_recovery` |
| `oom({ts?,call_id,parent_message_id,phase,evidence_path?,bump_to_memory_mib?})` | GAP-08; phase ∈ detected\|bumping\|retrying\|recovered\|fail_fast; bump default 1024 | `H_oom` |
| `run({ts?,run_id,terminal_reason,exit_code?,cli_deadline_ms?,storage_mode?,task_summary?})` | GAP-10; terminal_reason ∈ success\|fail_fast_oom\|capped_retries\|timeout_cli\|owner_abort\|infra_error; deadline default 180000; storage default `in_memory` | `I_run` |
| `contractJ({ts?,run_id,file_path,schema_valid,validation_errors,payload_sha256,event_count})` | GAP-11 (written by src/contract finalizer) | `J_contract` |
| `transcriptK({ts?,run_id,transcript_path,format,event_count,size_bytes})` | GAP-12 (written by src/contract finalizer) | `K_transcript` |
| `user({ts?,run_id,text,source?})` | GAP-14; source ∈ prompt\|arg\|stdin (default prompt) | `USER` |
| `toolCallStarted({ts?,call_id,parent_message_id,agent_slug,sandbox_id,command,timeout_ms?})` | GAP-03 (F-pre); timeout default 180000 | (no kind field) |
| `toolCallOutputChunk({ts?,channel,run_id,agent_id,tool_call_id,seq,payload,flush?})` | GAP-06 passthrough; flush=`"line"`; transcript line = full wire envelope verbatim; bus event = `{ts, call_id, stream, chunk}` (`call_id:=tool_call_id`, `stream:=channel`, `chunk:=payload`) | `output_chunk` |
| `depInstallOutputChunk({ts?,call_id,chunk})` | dep install chunks | (no kind field) |

### Events (bus topics)

- `record` — every emitted line, payload `{record}`
- `record.<RECORD_KIND>` — per-record topics
- `tool-call.started` / `tool-call.output_chunk` / `dep.install_output_chunk` — the locked event payloads
- `error` — listener-throw sink (emitters never throw)

### Redactor (AC-B5)

`registerValue(value,label)` adds an exact secret VALUE (e.g. the issued
peer token value) for `deep()` replacement; always-on heuristics cover
`Authorization: Bearer …`, `x-bahulam-local-token: …`, `peer_token=…`,
URL `user:pass@`, credential query params and `sk-…` API keys. Emission
core applies `deep()` to every line before ANY sink.

### Replay discriminator rule (transcript.jsonl)

`kind` values → record: `A_init|B…|J_contract|K_transcript|USER` and
`orchestrator|repository` (both = `B_registry_row`), `output_chunk`
(= tool-call.output_chunk wire envelope), plus the kind-less events
`tool-call.started` / `dep.install_output_chunk` discriminated by their
field shape at validation time.