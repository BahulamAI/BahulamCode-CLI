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
Keep the existing Bahulam backend and gateway running. Use `BAHULAM_ENV=local`, the local `BAHULAM_BACKEND_URL`,
and the local `BAHULAM_GATEWAY_URL` for agent processes and sign in with the CLI's normal login flow.

1. For an explicit Local-mode setup, run `bahulam workbench init --local --a2a-only --json`. Leave `BAHULAM_GATEWAY_URL` unset for initialization; this command only creates local registry, role, peer credential, and index files. The JSON reports the assigned worker port and the registry path contains the worker's `repo-…` ID. Managed mode is the default; it requires a CLI login and a reachable Control Plane at `http://127.0.0.1:8165` (or `BAHULAM_CONTROL_PLANE_URL`).
2. Start `bahulam serve --local --agent orchestrator --port 8777` in its own terminal. From the registered repo root, start `bahulam serve --local --agent worker --port <worker-port>`. Fetch each `/.well-known/agent-card.json` on loopback. The local CLI supplies a shared peer credential for RPCs; the Agent Cards are discoverable without it.
3. Run `bahulam workbench delegate <worker-id> "Read README.md and return the first heading"`. The outer and inner A2A task IDs are returned with the worker's evidence. The worker uses the existing Bahulam Gateway for model calls.

For OpenSandbox execution, start `docker compose up -d sandbox-server` and run `docker compose build wrapper` in the OpenSandbox wrapper checkout. Start the worker on its assigned port with `--sandbox-compose <absolute-path-to-opensandbox-compose-file>` and use `bahulam workbench exec <worker-id> "head -n 1 README.md"`.
The sandbox worker stages the assigned root's Git `HEAD` and mounts it read-only. The result includes the revision, sandbox ID, exit code, and up to the last 16,384 characters each of stdout and stderr. Local edits are outside the pinned snapshot. Stop the sandbox service and repeat the command to verify that the request fails without host execution. A sandbox-enabled worker accepts explicit sandbox commands; use the ordinary worker for conversational delegation. This local profile uses its existing Docker network, so it does not enforce an outbound network policy.

## Managed task flow

The local/demo path is the default. Steps 1–2 are implemented for it; steps 3–6 describe the target run/dispatch lifecycle.

1. `bahulam workbench init` (or the explicit alias `--control-plane`), bounded discovery in an enabled profile, and `workbench repo add|update|remove` maintain local roots and role/configuration files. The **CLI** separately posts the authenticated root manifest with stable root IDs, canonical paths, root kind, repo refs, access policy, and worker identities. The Control Plane returns a Workbench ID, which the CLI stores in `~/.bahulam/factory/workstation.json`. `bahulam workbench init --local` selects local-only mode and persists that choice.
2. A process supervisor starts the `orchestrator` and each root `worker`; each process publishes an Agent Card and registers its process-instance ID, role, agent ID, and route with the Control Plane. The Workbench probes cards for current availability. Process registration does not upload or replace the root manifest.
3. The Control Plane authorizes a run/task/attempt and assigns the overall task to the Workbench orchestrator. It dispatches the bounded task over A2A.
4. The orchestrator proposes overall decomposition and child delegation with the Control Plane. The child task/route is first recorded and authorized; only then does the orchestrator use `RemoteTrigger` to call the registered worker card.
5. The runtime reports progress and final evidence with `run_id`, `task_id`, `attempt_id`, `agent_id`, `process_instance_id`, and `a2a_task_id`. The Control Plane validates and durably records those events.
6. Cancellation, retries, stale attempts, and human acceptance are Control Plane decisions, not agent-local decisions.

The demo Control Plane accepts the root manifest at `PUT /v1/agent-runtime/workbench`; this replaces the authenticated user's full root list. Process registration uses `POST /v1/agent-runtime/register`. Both endpoints currently write in-memory demo state. `/v1/workbenches` remains a separate domain workbench model with repo/document references and agent assignments, not local filesystem roots. Hosted persistence, multiple Workbench profiles per user, and remote paired-runtime routing are not implemented.

## Initial integration status

There is one Workbench user experience (`bahulam workbench`) with deployment modes, not separate CLI and cloud Workbench products:

| Mode | Root and process management | Task routing and state | Observability |
| --- | --- | --- | --- |
| Managed (default) | CLI/TUI provisions local roots and agents, then syncs roots and process registrations to the Control Plane | Each task starts with an authenticated demo dispatch. The Control Plane authorizes the orchestrator claim and child delegation, while A2A carries the task to the local worker; correlated runtime events are acknowledged by the demo API | Local browser dashboard shows agent activity; the Control Plane inventory and in-memory dispatch/event records are available separately. This is local/demo observability, not a durable hosted run ledger. |
| Local (opt-in) | CLI/TUI owns the local registry and local Bahulam Code processes | Local orchestrator delegates directly over loopback A2A; local journals and agent task stores hold runtime state | CLI status plus the CLI-hosted browser dashboard, scoped by project/root |
| Managed (target) | CLI/TUI provisions and syncs roots/runtimes; Control Plane is authoritative for managed registration and policy | CLI submits runs to the Control Plane; it authorizes dispatch/delegation and records task state/events while A2A carries bounded agent messages | The Workbench dashboard renders Control Plane run events and local agent health; a hosted Factory UI may provide the same account view |

Each logical agent keeps separate `routes.local` and `routes.managed` Agent Card URLs in the workstation registry, under the same root/agent ID. The CLI selects the URL for the configured mode, and the Control Plane receives the Managed URL. The two servers can coexist on their mode-specific ports; changing modes no longer requires relabeling or stopping the other mode's process. Older single-route rows are migrated by treating their existing URL as the Local route and deriving a Managed route.

The local dashboard is part of Bahulam Code and is available with `bahulam workbench dashboard`; it is not a second Workbench runtime. The Factory web app is a hosted UI for managed Workbench state, not a prerequisite for managing a local Workbench.

The current `bahulam serve` and `RemoteTrigger` provide A2A transport. Workbench init writes a local endpoint registry and agent profiles. Managed mode is the default and uses the HTTP runtime adapter; `workbench init` first syncs roots and starts managed A2A processes. Pass `--local` to opt out; pass `--managed` or `--control-plane` to switch back. The selected mode is persisted in `~/.bahulam/factory/workstation.json`. A managed Workbench task creates an initial dispatch through the demo API before sending its A2A message; each agent claims its assigned reference, and the orchestrator obtains a separate authorized reference before delegating to a worker. The Control Plane's demo scaffold includes root-sync, process-registration, dispatch/claim, delegation, and event endpoints plus schemas in `bahulam-control-plane/contracts/`; the detailed contract is in `bahulam-control-plane/docs/workbench-agent-runtime-contract.md`. Dispatch records and event receipts are in-memory demo state, not a durable production run ledger.

The CLI syncs roots and process registrations to the demo API in the default Managed mode. Managed Workbench session and `send`/`delegate`/`exec` commands create a request-scoped initial dispatch, then pass its reference over the authenticated loopback A2A connection. Agent processes claim the reference, authorize child delegation, and require acknowledged start and terminal events. `bahulam workbench status --control-plane` reads the caller-scoped inventory (roots, paths, access, agent mapping, Agent Card routes, and last reported runtime state); the normal `workbench status` continues to probe local agents. `bahulam workbench dashboard` shows the same Control Plane inventory in its **Control Plane** section. The browser calls a loopback-only CLI endpoint; the CLI keeps the Bahulam bearer token server-side. Run creation is currently a local/demo dispatch scaffold with client-generated correlation IDs; durable hosted run creation, retries, cancellation, event storage, and process supervision remain unwired. Local registry entries are configuration; probe Agent Cards before treating a process as live. Do not send secrets or broad filesystem permissions in A2A task bodies. Hosted orchestration cannot address a developer's loopback-only agent; it needs an authenticated outbound runtime connection or a reachable worker service.

The Control Plane's API and Temporal worker must not execute repository tools on their own host. Hosted Bahulam Code execution belongs inside the scoped sandbox/worktree provisioned for the authorized attempt.

## Agent-side managed integration

`runA2AServer({ controlPlane })` accepts an in-process adapter. `bahulam serve --local --control-plane` selects the HTTP adapter, which uses the existing Bahulam login token for the demo Control Plane API. `workbench init` enables that mode for the Workbench profile by default and persists the setting; use `workbench init --local` when the Control Plane should not receive registry data.

| Adapter method | Runtime expectation |
| --- | --- |
| `registerRuntime` | Authenticate and register the logical agent ID, new process instance ID, role, and Agent Card endpoint. This is called by each agent process and is separate from the CLI's target Workbench/root-manifest post. The server accepts RPC requests after registration is acknowledged. |
| `claimDispatch` | Verify and atomically claim the dispatch reference for the intended agent and process. Bind the instruction digest, requested operation, optional delegated worker, and A2A task ID. Return the authorized run, task, and attempt IDs. |
| `authorizeDelegation` | Record and authorize the child using the parent attempt and selected worker. Return a dispatch reference bound to that worker and instruction. The orchestrator sends the A2A message only after authorization. |
| `recordEvent` | Commit and acknowledge correlated `started`, `completed`, or `failed` events. Use the event ID for idempotency. The runtime stops before execution if the start event is unacknowledged and withholds a successful result if the terminal event is unacknowledged. |

Managed dispatch references stay on the registered loopback JSON-RPC path and are omitted from the exposed A2A message history. Recorded lifecycle events contain correlation IDs and state, with no instruction or result contents. The managed server routes explicit child tasks through authorization and blocks free-form `RemoteTrigger` calls from model tools. Managed cancellation, background event retries, hosted runtime connectivity, and protected durable artifact storage require further integration.

The smoke test starts an orchestrator and two workers, uses a test adapter and a loopback model stub, and verifies rejection, authorization ordering, and parent/child event correlation. Run `node --test test/test-managed-a2a.mjs` from the CLI checkout. A production acceptance run still requires authenticated registration and event acknowledgements from the real Control Plane, backed by its durable database.
