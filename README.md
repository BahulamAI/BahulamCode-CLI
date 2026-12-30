# Bahulam Code

Bahulam Code is a terminal coding agent that works in your repository. Ask it to trace a code path, fix a failing test, or plan a change across packages. Follow its file reads, review its edits as diffs, and see which checks it ran. The full-screen Rust terminal keeps the plan pinned below the conversation and shows which tool each sub-agent is using in a side panel.

[Getting started](https://docs.bahulam.ai/getting-started) · [Command reference](https://docs.bahulam.ai/code/commands) · [npm package](https://www.npmjs.com/package/@bahulam/code) · [Benchmark results](https://github.com/BahulamAI/bahulam-benchmarks)

## Install and sign in

You need Node.js 18 or newer and npm. From the repository you want to work in, run:

```sh
npm install --global @bahulam/code@latest
bahulam login
bahulam
```

`bahulam login` opens your browser to sign in to Bahulam for managed model access. To try the CLI without a global install, run `npx --yes @bahulam/code@latest login` once, then `npx --yes @bahulam/code@latest`. The `bahulam-code` command is an alias for `bahulam`.

Check the installed version with `bahulam --version`. To choose a specific release, inspect the published tags with `npm view @bahulam/code dist-tags` and install the exact version you want, for example `npm install --global @bahulam/code@0.2.6`.

## Try a first task

Start with a question you can verify against your own code. For example, in a checkout service:

```text
Trace how an empty cart reaches order creation. Show me the relevant files and tests.
```

Once you have the explanation, continue in the same session:

```text
Reject empty carts before creating an order. Add a regression test and run the checkout tests.
```

When a tool needs approval, review the command or file change and choose whether to allow it. Expand a tool result with **Show details** to inspect its output. To ask a single question from the shell, run `bahulam "Where are the checkout tests?"`.

| In the session | What it does |
| --- | --- |
| `/explore <question>` | Send a read-only sub-agent to investigate the codebase. |
| `/tui fullscreen` | Follow the conversation, pinned plan, and agent activity together. |
| `/tui inline` | Return to the inline Rust terminal in the same session. |
| `/diff` | Review unstaged changes to tracked files. |
| `/resume` | Choose a saved session for the current project. |
| `/status` | Inspect the current session and model usage. |
| `/help` | Browse the available slash commands. |

## Models and providers

The Bahulam model catalog includes the following model families. The IDs below are examples from the bundled catalog. In a session, use `/model refresh` to fetch the current platform catalog, `/model list text` to list text models, and `/model` to choose models by role. Availability depends on your account and route.

| Provider | Model family | Example catalog ID |
| --- | --- | --- |
| <img src="https://github.com/anthropics.png?size=48" width="22" height="22" alt=""> Anthropic | Claude | `anthropic/claude-sonnet-4-6` |
| <img src="https://github.com/openai.png?size=48" width="22" height="22" alt=""> OpenAI | GPT | `openai/gpt-4.1` |
| <img src="https://github.com/google-deepmind.png?size=48" width="22" height="22" alt=""> Google DeepMind | Gemini | `google/gemini-2.5-pro` |
| <img src="https://github.com/deepseek-ai.png?size=48" width="22" height="22" alt=""> DeepSeek | DeepSeek | `deepseek/deepseek-v4-flash` |
| <img src="https://github.com/QwenLM.png?size=48" width="22" height="22" alt=""> Qwen | Qwen Coder | `qwen/qwen3-coder` |
| <img src="https://github.com/mistralai.png?size=48" width="22" height="22" alt=""> Mistral AI | Codestral | `mistralai/codestral-2508` |

The catalog also includes Kimi, Llama, Grok, GLM, and Nemotron. To select a coding model by ID, enter, for example, `/model deepseek/deepseek-v4-flash`. For a direct, single-instruction run with your own credentials, `bahulam --direct -p "Explain the checkout flow"` accepts `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY` from your environment. [Model selection guide](https://docs.bahulam.ai/code/models)

## Terminal and project setup

- **Supported platforms.** The package includes the Rust terminal for macOS (Apple silicon and Intel), Linux with glibc (ARM64 and x64), and Windows x64. Interactive sessions start in Rust inline view when the native runtime is available. The Node terminal is the fallback. Switch to it with `/tui default`.
- **Project instructions.** Put build commands and repository conventions in `AGENTS.md`. Use `/status context` to see which instruction files were loaded.
- **Skills and tools.** Add a reusable skill at `.agents/skills/<name>/SKILL.md`, and inspect it with `/skills list`. Connect external tools through MCP. [Skills guide](https://docs.bahulam.ai/code/skills) · [MCP configuration](https://docs.bahulam.ai/code/mcp)
- **Local workspace.** Run `bahulam workspace open .` to inspect local files in a browser. The CLI keeps session history and configuration under `~/.bahulam/` by default.
- **MCP sign-in.** Register OAuth servers with `bahulam mcp add <name> --url <url> --oauth`, then run `bahulam mcp login <name>`. API-key servers support a masked `--api-key` prompt or environment references in headers. You can run these from the composer with `!bahulam mcp …`. [Authentication and credential storage](./docs/mcp-authentication.md)

## Local Workbench setup

Use Node.js 20 or later, Git, and a running local Bahulam backend and gateway. Start the web app if you need to sign in. Use your team's platform Compose project and development environment settings. The PowerShell examples below use the workstation ports `18111`, `18180`, and `3100`. Use the published ports on your machine.

After pulling the CLI changes, install the locked dependencies in the CLI checkout. Paste this configuration block into each PowerShell terminal used below and replace the example checkout paths with yours.

```powershell
$cli = 'C:\src\BahulamCode-CLI'
$repo = 'C:\src\Bahulam-a2a'
$sandboxRepo = 'C:\src\Bahulam-OpenSandbox'
$entry = Join-Path $cli 'src\terminal\main.mjs'
$env:BAHULAM_HOME = Join-Path $HOME '.bahulam'
$env:BAHULAM_ENV = 'local'
$env:BAHULAM_BACKEND_URL = 'http://127.0.0.1:18111'
$env:BAHULAM_WEB_URL = 'http://localhost:3100'
$gateway = 'http://127.0.0.1:18180/v1'
$env:BAHULAM_GATEWAY_URL = $gateway
```

### Initialize and sign in

```powershell
Set-Location $cli
npm.cmd ci
node $entry login
Remove-Item Env:BAHULAM_GATEWAY_URL -ErrorAction SilentlyContinue
node $entry workbench init --dir $repo --json
$env:BAHULAM_GATEWAY_URL = $gateway
```

For the complete default setup, run `node $entry workbench init --dir $repo`. Workbench defaults to **Managed** mode: it syncs roots and agent registrations to the local Control Plane at `http://127.0.0.1:8165` and starts managed A2A agents. Sign in first and make sure the Control Plane is running; set `BAHULAM_CONTROL_PLANE_URL` if it uses another address. Use `--local` to opt out of Control Plane registration and run a local-only Workbench; use `--managed` or `--control-plane` to switch back. The selected mode is saved in `~/.bahulam/factory/workstation.json`. Each root retains distinct Local and Managed Agent Card routes under the same registry ID, so changing modes does not require stopping the other mode's worker. The command uses the current project when `--dir` is omitted, reuses a healthy OpenSandbox at the configured local port, builds/starts it from the deployment Compose file when needed, builds the repository index, and starts or reuses the orchestrator and repo worker. Compose supplies the OpenSandbox source checkout; set `BAHULAM_OPENSANDBOX_BUILD_CONTEXT` only when that service has no valid build context. `--a2a-only` skips OpenSandbox and its health check; it does not change the Managed/Local mode. `--skip-agents` leaves the A2A processes stopped; `--dry-run` previews without writing files or starting services. Repeat init for each repo you want to register. Skip `login` if this Bahulam home already has a valid local session.

Workbench sandbox settings live in `~/.bahulam/factory/workstation.json` and contain no credentials. The default `sandbox.mode` is `auto`: reuse a healthy local server, otherwise start the configured Compose service. Choose `existing` to require a running server, `compose` to always manage the Compose service, or `disabled` to run the A2A workstation without OpenSandbox. The file can set `host`, `port`, `compose_dir`, and `build_context`; `--sandbox-mode` and the `BAHULAM_OPENSANDBOX_*` variables override it for a run.

If another service owns the orchestrator port, export `BAHULAM_WORKBENCH_LOCAL_ORCHESTRATOR_PORT=8877` before running Local Workbench. Managed mode has a separate override, `BAHULAM_WORKBENCH_MANAGED_ORCHESTRATOR_PORT` (default `8778`). Values must be integers from 1024 to 65535. Keep the override set for init, discovery, and interactive sessions so startup and registered Agent Card routes agree. Existing orchestrator routes are updated when the override is set; repository worker ports are unaffected. This does not stop any service on the old port.

### Delegate a task

After init, look up the worker for the selected repository and submit a task.

```powershell
Set-Location $repo
$registryPath = Join-Path $env:BAHULAM_HOME 'factory\agent-registry.json'
$registry = Get-Content -Raw $registryPath | ConvertFrom-Json
$worker = $registry.agents | Where-Object project_root -eq (Get-Location).Path
if (-not $worker) { throw 'Run workbench init for this repository first.' }
$workerPort = ([uri]$worker.agent_card_url).Port
```

```powershell
Invoke-RestMethod 'http://127.0.0.1:8777/.well-known/agent-card.json'
Invoke-RestMethod $worker.agent_card_url
node $entry workbench delegate $worker.id 'Read README.md and return its first heading.'
```

The CLI submits the requested worker ID to the orchestrator. The orchestrator looks it up in the registry and uses `RemoteTrigger` to send the task over A2A JSON-RPC. The worker executes the task and returns an artifact. The terminal output includes the orchestrator and worker A2A task IDs. Agent profiles and routing survive a restart. A2A task history currently lives in the agent processes' memory.

### Build or refresh OpenSandbox and the dashboard

From the OpenSandbox checkout, start the server and rebuild the one-shot wrapper after pulling its changes.

```powershell
Set-Location $sandboxRepo
docker compose up -d --build sandbox-server
docker compose build wrapper
Invoke-RestMethod 'http://127.0.0.1:8090/health'
```

Stop the conversational worker with `Ctrl+C`. From the registered repo in terminal 2, start a sandbox worker on the same port. From terminal 3, submit an explicit command.

```powershell
# Terminal 2
node $entry serve --local --agent worker --port $workerPort --sandbox-compose (Join-Path $sandboxRepo 'docker-compose.yml')
```

```powershell
# Terminal 3
node $entry workbench exec $worker.id 'head -n 1 README.md'
```

The result includes the pinned Git revision, sandbox ID, stdout, stderr, and exit code. Restart the CLI agent terminals after updating the CLI. The OpenSandbox wrapper runs in a fresh container for each `workbench exec`. For dashboard source changes, rebuild the dashboard service with your existing Compose project. If you use the standalone local dashboard Compose file, run `docker compose -f docker-compose.dashboard.local.yml up -d --build deployment-dashboard` from the dashboard checkout with its local environment configured.

### Workbench observability

In another terminal using the same `BAHULAM_HOME` as the agents, run the CLI entry point from the setup above:

```powershell
node $entry workbench dashboard
```

Open [the local Workbench dashboard](http://127.0.0.1:8799/). Restart the CLI agent processes after updating their code so new runs emit activity. The dashboard reads profiles created by `workbench init`, checks each registered Agent Card, and shows recent A2A tasks, handoffs, tool calls, sandbox execution and model usage. Cost is shown in USD when the gateway supplies it. A missing cost is labeled as unreported.

Expand a repository agent to see the profiles created, updated, or preserved by its most recent recorded Workbench configuration. The shared orchestrator and the repository worker are independently served. The repository explorer is a local specialist profile.

### Review pinned evidence across repositories

In the interactive CLI or Workbench session, ask for a two-repo or multi-repo review and name the repositories, files, and exact claims to check. For example:

> Run a two-repo review. In the Bahulam-a2a repo, verify that docs/workbench-control-plane-integration.md contains "Agent Cards". In the Bahulam-backend repo, verify that app/main.py contains '@app.get("/health")'. Use the hello-world plugin to count the words in each claim.

The Workbench orchestrator builds the plan in memory from its registry, pins each repo's current Git commit, and selects the installed `hello-world` entry agent for `word_count`. Planning, worker handoffs, specialist runs, and plugin calls share one run ID. For a one-shot invocation, use `bahulam --print "<the same prompt>"`. If the request lacks repo names, file paths, or exact claims, supply the missing details and retry.

Use **docs-led two-repo review** in the prompt to run the dependent handoff. The docs worker checks the first claim and requests the planned backend worker. The orchestrator brokers the A2A handoff and sends the pinned backend evidence back to the docs worker for a tool-free continuation. The dashboard shows the request, waiting state, backend result, and resumed docs task under the original run ID. The continuation reuses the evidence without executing the earlier plugin calls again.

Open the installed plugin workspace for an existing run with `bahulam plugin hello-world <docs-repo-path> --workbench-run <run-id>`. Open the plugin view from **Plugins** and expand **Workbench run**. The workspace loads that plugin's call outcomes and recorded counts through the existing authenticated local workspace service.

Run `bahulam workbench repo list --kind repository --json` to find worker IDs. From each worker's Git checkout, get the revision to review with `git rev-parse HEAD`. Start the orchestrator and the workers, then save a review plan such as:

```json
{
  "checks": [
    {
      "workerId": "repo-docs-id",
      "revision": "<full docs commit ID>",
      "path": "docs/api.md",
      "contains": "GET /health"
    },
    {
      "workerId": "repo-backend-id",
      "revision": "<full backend commit ID>",
      "path": "tests/routes.txt",
      "contains": "GET /health"
    }
  ]
}
```

Run `bahulam workbench review review-plan.json`. Replace a check's `workerId` with `repository` to select the registered worker by an exact root path or unique checkout folder name. The orchestrator verifies the worker's Agent Card advertises `repository.inspect` by default. A check can specify a different `capability`.

Each worker checks its committed Git blob and returns the commit, file path, SHA-256 and matching line. The orchestrator reports whether any checks disagree after every worker returns valid evidence. An unavailable worker blocks synthesis and produces a failed review result with the affected worker ID. The dashboard shows progress, ownership and synthesis dependencies under the same run ID. A manually repeated review starts a separate run. Workbench does not automatically replay failed plugin calls. Ctrl+C requests cancellation of an accepted Local A2A task and its active handoffs. Managed cancellation requires Control Plane authorization.

A review check can also include a `specialist` object with `agent`, `pluginTools`, and `instruction`. For example, use `"agent": "plugin:hello-world/hello-greeter"`, `"pluginTools": ["word_count"]`, and ask the specialist to count the words in the claim and summarize the verified evidence. The repository worker reads the pinned file first, runs the specialist scoped to the required plugin tools, and returns the evidence and specialist handoff. A failed or missing required plugin call blocks synthesis. The existing review journal retains evidence references, specialist IDs and plugin call outcomes.

Managed prompt reviews use the existing Control Plane dispatch and claim endpoints. The demo authorizes only `plugin:hello-world/hello-greeter` with the installed `hello-world.word_count` tool on a registered evidence worker. The worker checks the claim receipt before it runs the specialist and permits one call to each granted tool. For a local demo restart, sync the roots again and re-register the managed agents for new work. Completed review evidence remains readable in the original Workbench journal under the same run ID.

If a replacement agent registers while an older task is still queued or running, the run-state API reports that task as interrupted. Automatic recovery of unfinished attempts requires the Control Plane's durable execution repository and remains separate from local journal recovery.

In Local mode, a worker that declares the `delegate` tool can run a named specialist from its CLI agent catalog, or select a specialist by the required installed `plugin_tools`. If multiple specialists qualify, provide the agent name. A specialist can use `workbench_run_status` if its profile declares that tool. It shows only state and dependencies for the current run. `RemoteTrigger` callers can request `structured: true` to receive a handoff with findings, evidence references, plugin calls, open questions and specialist attribution.

Select a run in **Context** to see the agents that handled it, their elapsed execution times, and the exact JSONL files containing their events. **Read live result** asks the selected agent for its A2A Task and displays the result artifact while that task is in the agent's in-memory store. **Usage** can show the selected run or all recent runs.

**Capabilities** lists Workbench subagents, discovered skills and configured MCP servers alongside observed calls in the current scope. A configured MCP server may have zero calls. Restart the Workbench agent processes to record the new capability and cache fields on future runs. A cache hit rate uses only responses with an explicit cache-read count and a known inclusive prompt-token count. Cache writes and missing values are displayed separately.

Use `node $entry workbench logs --task <task-id>` from the same Bahulam home to read the recent event journal in a terminal. The command includes delegated child tasks. Add `--agent <id>` to narrow the view to one agent. Agent startup and stderr are available in the respective agent terminals. Backend and Gateway container logs can be read using `docker logs --tail 100 <container-name>`.

Expand **Files and artifacts** in Context for recorded skill-file activity, `AGENTS.md` documents supplied to the model, and A2A result counts. The audit records file identifiers and artifact IDs. File contents, edits made through shell commands and manually modified files are outside the file audit.

Agent processes append observability metadata to JSONL under `BAHULAM_HOME/factory/observability`. Use `bahulam workbench logs --run <run-id> --json` to read the recent events for one run. The same journal stores the outcome and evidence references for pinned reviews, so the dashboard's **Read result** can recover those when a worker or orchestrator restarts. Prompts, raw tool output, file contents, and credentials stay out of the journal. This recovery covers the recent local journal window. The demo Control Plane still loses its registry and authorization state on restart.

The [Control Plane integration notes](docs/workbench-control-plane-integration.md) describe the managed lifecycle and the current test adapter. Run `node --test test/test-managed-a2a.mjs` from the CLI checkout to exercise that adapter with a test orchestrator and workers. Managed end-to-end verification requires the canonical service, schemas, and development credentials.

## Documentation and development

- [Getting started](https://docs.bahulam.ai/getting-started) · [All commands](https://docs.bahulam.ai/code/commands) · [Troubleshooting](https://docs.bahulam.ai/troubleshooting)
- [Agents and sub-agents](https://docs.bahulam.ai/code/agents) · [Tool approvals](https://docs.bahulam.ai/code/approvals)
- [Terminal appearance, session behavior, and plugin settings](./docs/terminal-and-plugins.md)
- [Original Knowledge Engine V2 in the CLI: setup, storage and validation](./docs/knowledge-v2-node.md)
- [Release and packaging guide](./RELEASE.md) · [Apache 2.0 license](./LICENSE)

Search defaults to V2 over current working files (including eligible untracked
files), with a 3,000-token context limit. Documentation-only roots use
Markdown-aware Text retrieval; mixed projects can use `search_project_context`.
Node 22.21+ and Git are required. Set `BAHULAM_SEARCH_ENGINE=v1` to use legacy
search. Existing graph commands remain available.

To work on the CLI from a source checkout, run `npm ci` and `npm test`. For Rust terminal changes, also run `npm run test:tui`.
