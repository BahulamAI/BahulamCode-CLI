# Bahulam Workbench command sheet

Use this PowerShell sheet for the `feature/workbench-managed-registry` checkout. Run the quick check first. Use the startup commands only for services that are down.

## 1. Set up the PowerShell window and check health

```powershell
$root = "$env:USERPROFILE\Downloads\Bahulam-backend"
$worktree = "$env:USERPROFILE\.codex\worktrees\workbench-managed-default-check"
$cli = Join-Path $worktree 'BahulamCode-CLI'
$fixture = Join-Path $worktree 'repo-creation-fixture'
$secrets = Join-Path $root 'Bahulam-deploy-dashboard\bahulam-deploy-dashboard\secrets'
Set-Location -LiteralPath $cli
Remove-Item Env:BAHULAM_HOME -ErrorAction SilentlyContinue
$node = (Get-Command node.exe -All | Select-Object -Last 1).Source
$entry = Join-Path $cli 'src\terminal\main.mjs'
$envFile = "--env-file=$(Join-Path $cli '.env')"

git status -sb
git log -1 --oneline
& $node --version

$urls = [ordered]@{
    Backend       = 'http://127.0.0.1:18111/health'
    Gateway       = 'http://127.0.0.1:18180/healthz'
    ControlPlane  = 'http://127.0.0.1:8165/health'
    ManagedOrch   = 'http://127.0.0.1:8778/.well-known/agent-card.json'
    ManagedCLI    = 'http://127.0.0.1:62025/.well-known/agent-card.json'
    ManagedTest   = 'http://127.0.0.1:62121/.well-known/agent-card.json'
    Dashboard     = 'http://127.0.0.1:8797/'
    OpenSandbox   = 'http://127.0.0.1:8090/health'
    WebChat       = 'http://127.0.0.1:3100/chat'
    WorkbenchDocs = 'http://127.0.0.1:3110/code/workbench'
}
foreach ($item in $urls.GetEnumerator()) {
    $status = curl.exe --noproxy '*' -s --max-time 5 -o NUL -w '%{http_code}' $item.Value
    '{0,-15} {1}  {2}' -f $item.Key, $status, $item.Value
}
```

`200` means the endpoint answered. `000` means curl received no HTTP response. Web chat, Docs, and OpenSandbox can be down while a Managed A2A smoke test passes. The Control Plane demo can return HTTP 200 with `live_execution_ready: false`. Use managed status and a real handoff to test the agent path.

## 2. Start only the services you need

**Backend and gateway** — wait for Docker Desktop to start, then run this in the PowerShell window from step 1.

```powershell
docker compose --env-file (Join-Path $secrets 'compose.runtime.env') -f (Join-Path $secrets 'compose.local.yml') up -d --wait
curl.exe -f http://127.0.0.1:18111/health
curl.exe -f http://127.0.0.1:18180/healthz
```

**Control Plane** — open a separate PowerShell window and leave this command running. The launcher converts the entire env-file path to forward slashes for Windows PowerShell.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Downloads\Bahulam-backend\start-workbench-control-plane.ps1"
```

**Dashboard** — if port `8797` is down, run the variable setup in step 1 in a separate PowerShell window, then leave this command running.

```powershell
& $node $envFile $entry workbench dashboard --port 8797
```

Open the [live Workbench dashboard](http://127.0.0.1:8797/). Port [3110](http://127.0.0.1:3110/code/workbench) serves the guide. Port [3100](http://127.0.0.1:3100/chat) serves the regular web chat.

**Optional web servers** — run each block in its own PowerShell window if you need these pages.

```powershell
Set-Location "$env:USERPROFILE\Downloads\Bahulam-backend\Bahulam-deploy-dashboard\bahulam-web\apps\bahulam"
npm.cmd run dev -- --hostname 127.0.0.1
```

```powershell
Set-Location "$env:USERPROFILE\.codex\worktrees\workbench-main-check\Bahulam-web-development\apps\bahulam-docs"
npm.cmd run dev -- --hostname 127.0.0.1
```

## 3. Check registration and routes

Run these commands in the CLI window from step 1.

```powershell
& $node $envFile $entry workbench status
& $node $envFile $entry workbench status --control-plane

$registry = Get-Content (Join-Path $worktree 'runtime-home\factory\agent-registry.json') -Raw | ConvertFrom-Json
$registry.agents | Select-Object id, workbench_mode, agent_card_url,
    @{Name='LocalRoute'; Expression={$_.routes.local}},
    @{Name='ManagedRoute'; Expression={$_.routes.managed}} | Format-List
```

`status` probes the active Agent Cards. `status --control-plane` queries the authenticated inventory. A root can be listed even when its worker process has no active registration.

| Agent | Local port | Managed port |
| --- | ---: | ---: |
| Orchestrator | 8777 | 8778 |
| CLI checkout worker | 29025 | 62025 |
| Fixture worker | 25121 | 62121 |

`agent_card_url` is the selected route. The other route can be saved while its process is stopped. To confirm a specific route, request `http://127.0.0.1:<port>/.well-known/agent-card.json`.

**Recover after a Control Plane restart.** Sync republishes roots and live runtime metadata when available. If the worker still shows no registration, run init for that specific repository. If init reuses a process whose Agent Card responds but whose runtime registration is still missing, restart that Workbench process in its owning terminal and rerun init so it registers at startup.

```powershell
& $node $envFile $entry workbench sync
& $node $envFile $entry workbench status --control-plane

# Initialize the CLI checkout worker if it is missing
& $node $envFile $entry workbench init --managed --a2a-only --skip-index --dir $cli

# Initialize the fixture worker only if you want to test in the fixture
& $node $envFile $entry workbench init --managed --a2a-only --skip-index --dir $fixture
```

`--a2a-only` skips OpenSandbox setup for this check. Sign in with `& $node $envFile $entry login` if this CLI profile needs authentication.

## 4. Run an interactive read, write, and shell check

Open the dedicated interactive CLI and type the prompts directly into Workbench. To test writes outside the CLI checkout, start from the fixture. For a task against the CLI source, use `Set-Location -LiteralPath $cli` instead.

```powershell
Set-Location -LiteralPath $fixture
& $node $envFile $entry workbench
```

Enter these prompts one at a time.

1. `Read only README.md and return its first Markdown heading. Do not write files.`
2. `Create workbench-check-01.md containing exactly A2A WRITE OK. Report the path and stop. Do not change any other file.` Use a new filename if you already ran the write test.
3. `Read workbench-check-01.md and report its contents. Do not write files.`
4. `Use the shell tool to run exactly git rev-parse --show-toplevel. Return the output and stop.`

Watch **Task context → Task timeline and event details** in the dashboard. In Managed mode, look for **Dispatch authorized → Handoff sent → worker tool call → Worker result received → Task completed**. While a task runs, `Esc` or `Ctrl+C` can interrupt the UI’s wait. Check the final events before retrying a write.

After exiting Workbench, verify the file directly.

```powershell
Get-Content -LiteralPath (Join-Path $fixture 'workbench-check-01.md')
```

**Use the one-command path to diagnose an error.** It selects the worker explicitly and prints its task IDs or error in PowerShell.

```powershell
Set-Location -LiteralPath $cli
& $node $envFile $entry workbench delegate repo-40a3fd41ea9e4996 'Read README.md only. Return its first heading.'
$LASTEXITCODE
& $node $envFile $entry workbench logs --task '<parent-task-id>'
```

Use `& $node $envFile $entry` for regular CLI chat. Use `& $node $envFile $entry workbench` for the interactive Workbench handoff tested here.

## 5. Understand Local and Managed mode

**Local** — CLI → local A2A orchestrator → registered repository worker. The agents authenticate with the peer credential from the same Workbench profile. The worker can still use the gateway for model calls. The Control Plane is outside this path.

**Managed** — CLI obtains a dispatch reference from the Control Plane → sends the task to the Managed orchestrator over A2A → orchestrator gets authorization for the child handoff → worker claims the assignment and executes it. Task events and the result are correlated with parent and worker task IDs. The Control Plane demo verifies the Bahulam sign-in through the backend and keeps its demo records in memory.

Switch modes explicitly, then check the dashboard label and routes. A fresh profile on this branch defaults to Managed. Use Local mode only when its ports belong to this profile. For example, an older main checkout can already own `8777`.

```powershell
& $node $envFile $entry workbench init --local --a2a-only --skip-index --dir $cli
& $node $envFile $entry workbench status

& $node $envFile $entry workbench init --managed --a2a-only --skip-index --dir $cli
& $node $envFile $entry workbench status --control-plane
```

## What changed

| Earlier gap | Change |
| --- | --- |
| The CLI targeted port `8165` while the Control Plane service was down. Windows PowerShell also mangled the mixed-slash `uv` path. | Started the separate Control Plane demo with the existing local backend identity settings. Added `start-workbench-control-plane.ps1` to normalize the full path. These are local setup changes. |
| `feature/workbench-managed-default` added Managed-by-default and separate routes, but sync called `writeAgentRegistry` without importing it. | Commit `d37f566` on `feature/workbench-managed-registry` imports the writer and saves the managed registry after the Control Plane sync succeeds. |
| The dashboard footer always said Local and could leave a stale connection label on a failed inventory response. | The same PR adds a live Local/Managed label and updates the connection status on errors. It also updates two tests for the branch default and Windows file mode behavior. |
| The main and feature checkouts could load the wrong profile or route to agents from the other checkout. | The ignored local `.env` files point to distinct Workbench profiles. The main runtime’s Local routes were restored. The checkout commands clear any shell override before loading `.env`. |

**Where to follow the code** — `src/workbench/session.mjs` handles the interactive prompt. `src/factory/workstation-config.mjs` stores the mode and `src/factory/workbench-routes.mjs` selects ports. `src/a2a/workbench-registration.mjs` syncs roots and runtimes. `src/a2a/control-plane-client.mjs` requests managed authorization. `src/a2a/serve.mjs` handles Agent Cards, task execution and handoff. `src/factory/run-journal.mjs` and `src/factory/dashboard.mjs` supply the live trace.

| Symptom | What to check |
| --- | --- |
| `fetch failed` on `8165` | Start the Control Plane and recheck `/health`. |
| Agent Card returns `200`, runtime says `not registered` | Check managed inventory and sync. Restart the affected agent if its registration remains absent. |
| A2A `401` | Check whether the CLI and running agents use the same Workbench profile. |
| `Task was not dispatched` in the Rust screen | Check the dashboard. The current UI can show this after an interrupted wait, even when the task reached the worker. |
| `Max turns (10) reached` | The worker received the task but exhausted its turn budget. Check the output file before retrying, and split broad tasks into smaller prompts. |

