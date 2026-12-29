# PostgreSQL to Supabase A2A example

The package defines three independent agents. The plugin manifest declares tool schemas and handlers. The agent YAML files select those tools and provide instructions. The existing Bahulam runtime compiles the definitions and serves an A2A endpoint for each agent.

| Agent | Port | Tools |
| --- | --- | --- |
| Table Migrator | 8861 | Prepare an archive for one allowlisted table. Restore the exact approved archive into the configured target. |
| Migration Verifier | 8863 | Compare current source and restored destination rows for a completed run. |
| Migration Doc Writer | 8862 | Read the recorded events for the supplied run ID and write a Markdown report. |

Run the workspace launcher once. It reads workspace.yaml, compiles the plugin definitions, and starts all three workers on loopback. To hand off a result, send the migration run ID returned by the first A2A task to the documentation worker in a second A2A task. Both workers read the same local run directory.

## Run the fixture tests

From the repository root in PowerShell:

~~~powershell
$node = "$env:ProgramFiles\nodejs\node.exe"
& $node --test examples/postgres-supabase-migration/migration.test.mjs test/test-compiled-a2a-worker.mjs
~~~

The fixture starts all three agents from workspace.yaml. It requests a preparation over A2A, extracts the new run ID from the result, sends that ID to the doc writer, and verifies summary.md records that run as prepared. It also checks separate tool grants and refusal to restore without approval. It uses a test Gateway. Set `BAHULAM_MIGRATION_TEST_CONTAINER` to a disposable PostgreSQL fixture container with `fixture_source.public.fixture` and an empty `fixture_target` database to run real export, restore, verification, and the summary handoff. With `BAHULAM_MIGRATION_TEST_REPORT_DIR` set to an absolute folder, the test saves the summary, restore receipt, and verification receipt under the run ID.

## Start the workspace in PowerShell

Use a fresh demo profile. Run this setup once from the repository root.

~~~powershell
$node = "$env:ProgramFiles\nodejs\node.exe"
$env:BAHULAM_HOME = "$env:TEMP\bahulam-migration-agent-demo"
$env:BAHULAM_MIGRATION_RUNS = "$env:BAHULAM_HOME\runs"
$pluginRoot = "$env:BAHULAM_HOME\plugins"
$installed = "$pluginRoot\postgres-supabase-migration"
New-Item -ItemType Directory -Force -Path $pluginRoot | Out-Null
if (Test-Path $installed) { throw "Use a fresh demo profile or review the plugin already at $installed." }
Copy-Item -Recurse -LiteralPath .\examples\postgres-supabase-migration -Destination $installed
Get-Command pg_dump, pg_restore -ErrorAction Stop
~~~

In the workspace terminal, set your existing `BAHULAM_GATEWAY_URL` and `BAHULAM_GATEWAY_TOKEN` settings, plus `BAHULAM_MIGRATION_SOURCE_URL` and `BAHULAM_MIGRATION_TABLES`. The source credential needs read access to the selected standalone table. Put only approved schema-qualified names in the comma-separated table list. PostgreSQL URLs use certificate verification by default. `sslmode=disable` is accepted for loopback fixtures.

~~~powershell
# Terminal 1, from the repository root
& $node .\examples\postgres-supabase-migration\start-workspace.mjs
~~~

~~~powershell
# Terminal 2, from the repository root
$node = "$env:ProgramFiles\nodejs\node.exe"
Invoke-RestMethod 'http://127.0.0.1:8861/.well-known/agent-card.json' | Select-Object name, skills
Invoke-RestMethod 'http://127.0.0.1:8863/.well-known/agent-card.json' | Select-Object name, skills
Invoke-RestMethod 'http://127.0.0.1:8862/.well-known/agent-card.json' | Select-Object name, skills
& $node .\examples\postgres-supabase-migration\send.mjs 8861 'Prepare public.fixture and return the run ID and archive hash.'
$runId = '<run ID printed by the migrator>'
& $node .\examples\postgres-supabase-migration\send.mjs 8862 "Summarize migration run $runId."
~~~

Review the archive and target before restoring. Set `BAHULAM_MIGRATION_TARGET_URL` to the approved Supabase development database in the migration worker terminal. Stop the workspace with Ctrl+C, set `BAHULAM_MIGRATION_APPROVED_ARCHIVE` to the literal `<run ID>:<archive SHA-256>` value, and restart the workspace. The approved value comes from the preparation receipt. Then send the restore and refresh the report.

~~~powershell
& $node .\examples\postgres-supabase-migration\send.mjs 8861 "Restore migration run $runId."
& $node .\examples\postgres-supabase-migration\send.mjs 8863 "Verify migration run $runId."
& $node .\examples\postgres-supabase-migration\send.mjs 8862 "Summarize migration run $runId."
~~~

This example expects a standalone table, a schema that already exists on the target, and a fresh target table name. Review extensions, foreign keys, custom types, and Supabase access policies separately. The restore uses one transaction and preserves existing tables by omitting drop and replacement operations. A failed or interrupted restore leaves a receipt for operator review before another attempt. The archive contains source table data. Keep the run directory in approved local storage with access restricted to the operator and worker accounts.

The verifier requires `psql` and read access to both connections. It compares sorted row content, records counts and the match outcome, and keeps row data out of tool results and reports. The comparison is capped at 4 MiB per database. It compares the current source contents, so keep the fixture stable between export and verification.
