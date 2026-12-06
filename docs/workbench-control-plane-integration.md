# Workbench and Control Plane integration

This document records the initial integration boundary between Bahulam Code's local Workbench/A2A runtime and the Bahulam Control Plane.

## Roles and ownership

- `orchestrator`: one coordination agent per Workbench. It proposes bounded cross-root delegation.
- `worker`: one Bahulam Code agent per explicitly registered root by default. Its identity includes the root ID; the common runtime slug is `worker`.
- Bahulam Code owns local root setup, scoped agent execution, Agent Cards, and A2A transport.
- Bahulam Control Plane owns authorization, durable runs/tasks/attempts, dispatch policy, cancellation, and audit/evidence records.
- A2A is the communication protocol. It does not grant file access, authorize work, or serve as the durable ledger.

The read-only `repo-explorer` remains a local specialist and is not an A2A endpoint by default.

## Local Workbench verification

Use Node.js 20 or later for the A2A runtime and run `npm ci` in the CLI checkout after pulling. From source, replace `bahulam` in the commands below with `node <absolute-cli-checkout>/src/terminal/main.mjs`.
Keep the existing Bahulam backend and gateway running. Use `TARANG_ENV=local`, the local `TARANG_BACKEND_URL`,
and the local `BAHULAM_GATEWAY_URL` for agent processes and sign in with the CLI's normal login flow.

1. From each Git repository root, run `bahulam workbench init --a2a-only --json`. Leave `BAHULAM_GATEWAY_URL` unset for initialization; this command only creates local registry, role, peer credential, and index files. The JSON reports the assigned worker port and the registry path contains the worker's `repo-…` ID.
2. Start `bahulam serve --local --agent orchestrator --port 8777` in its own terminal. From the registered repo root, start `bahulam serve --local --agent worker --port <worker-port>`. Fetch each `/.well-known/agent-card.json` on loopback. The local CLI supplies a shared peer credential for RPCs; the Agent Cards are discoverable without it.
3. Run `bahulam workbench delegate <worker-id> "Read README.md and return the first heading"`. The outer and inner A2A task IDs are returned with the worker's evidence. The worker uses the existing Bahulam Gateway for model calls.

For OpenSandbox execution, start `docker compose up -d sandbox-server` and run `docker compose build wrapper` in the OpenSandbox wrapper checkout. Start the worker on its assigned port with `--sandbox-compose <absolute-path-to-opensandbox-compose-file>` and use `bahulam workbench exec <worker-id> "head -n 1 README.md"`.
The sandbox worker stages the assigned root's Git `HEAD` and mounts it read-only. The result includes the revision, sandbox ID, exit code, and up to the last 16,384 characters each of stdout and stderr. Local edits are outside the pinned snapshot. Stop the sandbox service and repeat the command to verify that the request fails without host execution. A sandbox-enabled worker accepts explicit sandbox commands; use the ordinary worker for conversational delegation. This local profile uses its existing Docker network, so it does not enforce an outbound network policy.

## Managed task flow

1. `bahulam workbench init` registers the root and writes local role/configuration files. It does not claim the A2A process is running.
2. A process supervisor starts the `orchestrator` and each root `worker`; each process publishes an Agent Card. The Workbench probes cards for current availability.
3. The Control Plane authorizes a run/task/attempt and selects an agent identity. Its dispatcher sends the bounded task to that agent over A2A.
4. An orchestrator delegation is first recorded and authorized as a child task; only then does it use `RemoteTrigger` to call the registered worker card.
5. The runtime reports progress and final evidence with `run_id`, `task_id`, `attempt_id`, `agent_id`, `process_instance_id`, and `a2a_task_id`. The Control Plane validates and durably records those events.
6. Cancellation, retries, stale attempts, and human acceptance are Control Plane decisions, not agent-local decisions.

## Initial integration status

The current `bahulam serve` and `RemoteTrigger` provide A2A transport. Workbench init writes a local endpoint registry and agent profiles. The Control Plane's runtime registration and event schemas are in `bahulam-control-plane/contracts/`; the detailed contract is in `bahulam-control-plane/docs/workbench-agent-runtime-contract.md`.

Live Control Plane dispatch, authenticated runtime registration, durable event ingestion, process supervision, and a Workbench health/status command are not wired yet. Do not present local registry entries as live agents. Do not send secrets or broad filesystem permissions in A2A task bodies. Hosted orchestration cannot address a developer's loopback-only agent; it needs an authenticated outbound runtime connection or a reachable worker service.

The Control Plane's API and Temporal worker must not execute repository tools on their own host. Hosted Bahulam Code execution belongs inside the scoped sandbox/worktree provisioned for the authorized attempt.

## Agent-side managed integration

`runA2AServer({ controlPlane })` accepts an in-process adapter. These method names are an internal JavaScript interface. A future adapter must translate calls using the canonical Control Plane schemas and authenticated API. The local CLI does not select a managed adapter by default.

| Adapter method | Runtime expectation |
| --- | --- |
| `registerRuntime` | Authenticate and register the logical agent ID, new process instance ID, role, and Agent Card endpoint. The server accepts RPC requests after registration is acknowledged. |
| `claimDispatch` | Verify and atomically claim the dispatch reference for the intended agent and process. Bind the instruction digest, requested operation, optional delegated worker, and A2A task ID. Return the authorized run, task, and attempt IDs. |
| `authorizeDelegation` | Record and authorize the child using the parent attempt and selected worker. Return a dispatch reference bound to that worker and instruction. The orchestrator sends the A2A message only after authorization. |
| `recordEvent` | Commit and acknowledge correlated `started`, `completed`, or `failed` events. Use the event ID for idempotency. The runtime stops before execution if the start event is unacknowledged and withholds a successful result if the terminal event is unacknowledged. |

Managed dispatch references stay on the registered loopback JSON-RPC path and are omitted from the exposed A2A message history. Recorded lifecycle events contain correlation IDs and state, with no instruction or result contents. The managed server routes explicit child tasks through authorization and blocks free-form `RemoteTrigger` calls from model tools. Managed cancellation, background event retries, hosted runtime connectivity, and protected durable artifact storage require further integration.

The smoke test starts an orchestrator and two workers, uses a test adapter and a loopback model stub, and verifies rejection, authorization ordering, and parent/child event correlation. Run `node --test test/test-managed-a2a.mjs` from the CLI checkout. A production acceptance run still requires authenticated registration and event acknowledgements from the real Control Plane, backed by its durable database.
