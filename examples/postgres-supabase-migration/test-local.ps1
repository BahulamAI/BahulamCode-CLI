param([switch]$KeepDatabase)

$ErrorActionPreference = 'Stop'
$node = "$env:ProgramFiles\nodejs\node.exe"
$fixture = 'bahulam-migration-fixture-' + [guid]::NewGuid().ToString('N').Substring(0,8)
$reportRoot = Join-Path $env:USERPROFILE "Documents\Bahulam-Migration-Reports\$fixture"
$previousContainer = $env:BAHULAM_MIGRATION_TEST_CONTAINER
$previousReportDir = $env:BAHULAM_MIGRATION_TEST_REPORT_DIR

docker run -d --name $fixture -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=fixture_source postgres:16 | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not start fixture PostgreSQL.' }
try {
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        docker exec $fixture pg_isready -h 127.0.0.1 -U postgres -d fixture_source | Out-Null
        if ($LASTEXITCODE -eq 0) { $ready = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw 'Fixture PostgreSQL did not become ready.' }

    docker exec $fixture createdb -U postgres fixture_target
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the target database.' }
    $env:BAHULAM_MIGRATION_TEST_CONTAINER = $fixture
    $env:BAHULAM_MIGRATION_TEST_REPORT_DIR = $reportRoot
    & $node --test (Join-Path $PSScriptRoot 'migration.test.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'The A2A migration test failed.' }

    docker exec $fixture psql -U postgres -d fixture_target -P 'null=(NULL)' -c 'SELECT id, label FROM public.fixture ORDER BY id; SELECT id, label FROM public.fixture_extra ORDER BY id;'
    if ($LASTEXITCODE -ne 0) { throw 'Could not query the restored rows.' }
    Write-Output "Reports saved under $reportRoot"
} finally {
    $env:BAHULAM_MIGRATION_TEST_CONTAINER = $previousContainer
    $env:BAHULAM_MIGRATION_TEST_REPORT_DIR = $previousReportDir
    if ($KeepDatabase) { Write-Output "PostgreSQL container available as $fixture" }
    else { docker rm -f -v $fixture | Out-Null }
}
