# PostgreSQL to Supabase A2A example

The example builds two database plugins and a workspace pack. Stage and install them separately through the Bahulam CLI. Each installed package includes the JavaScript it uses and can be selected independently.

| Package | Tools |
| --- | --- |
| PostgreSQL | `plugin.postgres.prepare_table` exports one allowlisted table. `plugin.postgres.describe_postgres_table` lists its columns and types from the configured source. `plugin.postgres.create_postgres_fixture` creates and seeds an explicitly enabled local sample table. |
| Supabase | `plugin.supabase.restore_table` restores the exact approved archive. `plugin.supabase.describe_supabase_table` lists columns and types for an allowlisted target table. |
| Migration workspace | `verify_run` compares rows. `write_summary` writes the recorded outcomes into Markdown. This pack also includes the workspace agent definitions. |

The workspace starts the migrator on port 8861, the verifier on 8863, the doc writer on 8862, and the PostgreSQL fixture operator on 8864. The migration agent's compiled allowlist selects export from the PostgreSQL plugin and restore from the Supabase plugin. A separate agent can be compiled with either description tool without receiving a migration tool grant.

A migration request inspects the source table, prepares one archive, and returns its run ID and hash. The operator reviews the archive and approves restore. The completion command then sends restore, verification, and summary tasks to their A2A agents using the same run ID.

## Run the fixture tests

From the repository root in PowerShell:

~~~powershell
$node = "$env:ProgramFiles\nodejs\node.exe"
& $node --test examples/postgres-supabase-migration/migration.test.mjs test/test-compiled-a2a-worker.mjs
~~~

The fixture starts the agents from workspace.yaml. It requests a preparation over A2A, extracts the new run ID from the result, sends that ID to the doc writer, and verifies summary.md records that run as prepared. It also checks separate tool grants and refusal to restore without approval. It uses a test Gateway. Set `BAHULAM_MIGRATION_TEST_CONTAINER` to a disposable PostgreSQL fixture container with empty `fixture_source` and `fixture_target` databases to run real export, restore, verification, and the summary handoff. With `BAHULAM_MIGRATION_TEST_REPORT_DIR` set to an absolute folder, the test saves the summary, restore receipt, and verification receipt under the run ID.

To use actual PostgreSQL clients inside Docker and save the report, run:

~~~powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\examples\postgres-supabase-migration\test-local.ps1
~~~

Add `-KeepDatabase` to leave the disposable database available for inspection. The script asks the fixture operator over A2A to create and inspect `public.fixture` and `public.fixture_extra`, then migrates each table with a separate run ID. It prints the migrated rows and saves the summary and receipts under `Documents\Bahulam-Migration-Reports`.

## Start the workspace in PowerShell

Use a fresh demo profile. Run this setup once from the repository root.

~~~powershell
$node = "$env:ProgramFiles\nodejs\node.exe"
$env:BAHULAM_HOME = Join-Path $env:TEMP ("bahulam-migration-" + [guid]::NewGuid().ToString("N"))
$env:BAHULAM_MIGRATION_RUNS = "$env:BAHULAM_HOME\runs"
$packages = & $node .\examples\postgres-supabase-migration\stage-plugins.mjs
if ($LASTEXITCODE -ne 0) { throw 'Plugin packaging failed.' }
foreach ($name in 'postgres', 'supabase', 'postgres-supabase-migration') {
    & $node .\src\terminal\main.mjs install (Join-Path $packages $name) --no-seed
    if ($LASTEXITCODE -ne 0) { throw "Plugin install failed for $name." }
}
Get-Command pg_dump, pg_restore, psql -ErrorAction Stop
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
& $node .\examples\postgres-supabase-migration\send.mjs 8861 'Migrate public.fixture from PostgreSQL to Supabase. Return the prepared run ID and archive hash.'
$runId = '<run ID printed by the migrator>'
& $node .\examples\postgres-supabase-migration\send.mjs 8862 "Summarize migration run $runId."
~~~

Review the archive and target before restoring. Set `BAHULAM_MIGRATION_TARGET_URL` to the approved Supabase development database in the migration worker terminal. Stop the workspace with Ctrl+C, set `BAHULAM_MIGRATION_APPROVED_ARCHIVE` to the literal `<run ID>:<archive SHA-256>` value, and restart the workspace. The approved value comes from the preparation receipt. Then run the completion command from Terminal 2 with the same absolute run directory that Terminal 1 uses.

~~~powershell
$env:BAHULAM_MIGRATION_RUNS = Read-Host 'Paste the absolute run directory from Terminal 1'
& $node .\examples\postgres-supabase-migration\complete-migration.mjs $runId
~~~

The command reads the restore receipt before dispatching verification. It then calls the doc writer and returns the summary path, match result, and row counts. A mismatch exits with an error and keeps the report.

This example expects a standalone table, a schema that already exists on the target, and a fresh target table name. Review extensions, foreign keys, custom types, and Supabase access policies separately. The restore uses one transaction and preserves existing tables by omitting drop and replacement operations. A failed or interrupted restore leaves a receipt for operator review before another attempt. The archive contains source table data. Keep the run directory in approved local storage with access restricted to the operator and worker accounts.

The verifier requires `psql` and read access to both connections. It compares sorted row content, records counts and the match outcome, and keeps row data out of tool results and reports. The comparison is capped at 4 MiB per database. It compares the current source contents, so keep the fixture stable between export and verification.

For an interactive fixture-only workspace, set `BAHULAM_MIGRATION_ALLOW_FIXTURE_CREATE=1`, point `BAHULAM_MIGRATION_SOURCE_URL` at a loopback database named `fixture_source`, and include the sample tables in `BAHULAM_MIGRATION_TABLES`. Send the fixture agent an explicit creation or inspection task on port 8864. Creation refuses existing tables and does not accept arbitrary SQL.
