# Workbench and Control Plane integration

This document records the initial integration boundary between Bahulam Code's local Workbench/A2A runtime and the Bahulam Control Plane.

## Roles and ownership

- `orchestrator`: one coordination agent per Workbench. It proposes bounded cross-root delegation.
- `worker`: one Bahulam Code agent per explicitly registered root by default. Its identity includes the root ID; the common runtime slug is `worker`.
- Bahulam Code owns local root setup, scoped agent execution, Agent Cards, and A2A transport.
- Bahulam Control Plane owns authorization, durable runs/tasks/attempts, dispatch policy, cancellation, and audit/evidence records.
- A2A is the communication protocol. It does not grant file access, authorize work, or serve as the durable ledger.

The read-only `repo-explorer` remains a local specialist and is not an A2A endpoint by default.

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
