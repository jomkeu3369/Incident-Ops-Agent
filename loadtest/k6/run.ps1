param(
    [Parameter(Mandatory = $true)][ValidateSet('before','after')][string]$Variant,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-z0-9-]{1,8}$')][string]$RunId,
    [int[]]$ReadVus = @(10, 50, 100, 200),
    [string]$Duration = '20s',
    [int]$Fanout = 50,
    [int]$Rounds = 40
)

$ErrorActionPreference = 'Stop'
$env:PHASE8_VARIANT = $Variant
$compose = @('compose', '-f', (Join-Path $PSScriptRoot 'compose.yaml'))
$results = Join-Path $PSScriptRoot '../../docs/eval/results/k6'
$run = "$Variant-$RunId"
New-Item -ItemType Directory -Force (Join-Path $PSScriptRoot 'work'), $results | Out-Null
if (Test-Path -LiteralPath (Join-Path $results "$run-db.txt")) { throw "Run ID already used: $run" }

function Invoke-Docker {
    docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker exit code $LASTEXITCODE" }
}

function Invoke-MySql([string]$Sql) {
    Invoke-Docker @compose exec -T mysql mysql -uroot -pphase8-root-local -D incident_ops --batch -e $Sql
}

function Invoke-K6([string]$Test, [string]$Label, [string[]]$Vars, [switch]$Warmup) {
    $exports = @()
    if (!$Warmup) {
        $exports = @('--summary-export', "/results/$Label.json", '--out', "csv=/work/$Label.csv.gz")
    }
    docker @compose run --rm --no-deps @Vars k6 run --quiet @exports "/scripts/$Test.js"
    if ($LASTEXITCODE -eq 99 -and $Test -eq 'read-mix' -and !$Warmup) {
        "Read thresholds crossed: $Label" | Add-Content -Encoding ascii $diagnostics
    } elseif ($LASTEXITCODE -ne 0) {
        throw "k6 exit code $LASTEXITCODE ($Label)"
    }
}

function Get-Locks {
    Invoke-MySql "SHOW GLOBAL STATUS WHERE Variable_name IN ('Innodb_row_lock_waits','Innodb_row_lock_time','Innodb_row_lock_time_max','Innodb_deadlocks');"
}

function Clear-Fixtures {
    Invoke-MySql "START TRANSACTION; DELETE FROM post_mortems WHERE incident_code LIKE 'P8-%' AND incident_code IN (SELECT incident_code FROM incidents WHERE service_name='phase8-test'); DELETE FROM remediation_executions WHERE incident_code LIKE 'P8-%' AND incident_code IN (SELECT incident_code FROM incidents WHERE service_name='phase8-test'); DELETE FROM remediation_approvals WHERE incident_code LIKE 'P8-%' AND incident_code IN (SELECT incident_code FROM incidents WHERE service_name='phase8-test'); DELETE FROM remediation_plans WHERE incident_code LIKE 'P8-%' AND incident_code IN (SELECT incident_code FROM incidents WHERE service_name='phase8-test'); DELETE FROM incidents WHERE incident_code LIKE 'P8-%' AND service_name='phase8-test'; COMMIT;"
}

function Reset-Backend {
    Invoke-Docker @compose stop -t 1 backend
    Invoke-Docker @compose up -d --wait --force-recreate --no-deps backend
}

Invoke-Docker @compose up -d --wait mysql
Clear-Fixtures
$diagnostics = Join-Path $results "$run-db.txt"
"UTC $([DateTime]::UtcNow.ToString('o'))" | Set-Content -Encoding ascii $diagnostics
Invoke-Docker image inspect "incident-ops-phase8-backend:$Variant" mysql:8.0 incident-ops-phase8-k6 --format '{{json .RepoTags}} {{.Id}}' | Add-Content -Encoding ascii $diagnostics
Invoke-MySql 'SELECT (SELECT COUNT(*) FROM incidents) AS incidents, (SELECT COUNT(*) FROM corpus_chunks) AS chunks, (SELECT COUNT(*) FROM remediation_plans) AS plans;' | Add-Content -Encoding ascii $diagnostics
foreach ($vus in $ReadVus) {
    Reset-Backend
    Invoke-K6 read-mix warm @('-e', 'VUS=5', '-e', 'DURATION=5s') -Warmup
    Invoke-K6 read-mix "$run-read-$vus" @('-e', "VUS=$vus", '-e', "DURATION=$Duration")
    $oomCount = @(docker @compose logs backend | Select-String 'OutOfMemoryError').Count
    "Read $vus VU: JVM OOM log lines = $oomCount" | Add-Content -Encoding ascii $diagnostics
}
Reset-Backend
Invoke-K6 approval-contention warm @('-e', 'FANOUT=10', '-e', 'ROUNDS=5', '-e', "RUN_ID=$run-w") -Warmup
'Before contention' | Add-Content -Encoding ascii $diagnostics
Get-Locks | Add-Content -Encoding ascii $diagnostics
Invoke-K6 approval-contention "$run-write-$Fanout" @('-e', "FANOUT=$Fanout", '-e', "ROUNDS=$Rounds", '-e', "RUN_ID=$run")
'After contention' | Add-Content -Encoding ascii $diagnostics
Get-Locks | Add-Content -Encoding ascii $diagnostics
$ledger = Invoke-MySql "SELECT COUNT(*) AS incidents, SUM(i.status='RESOLVED') AS resolved, SUM((SELECT COUNT(*) FROM remediation_approvals a WHERE a.incident_code=i.incident_code AND a.decision='APPROVED')=1) AS one_approved, SUM((SELECT COUNT(*) FROM remediation_executions e WHERE e.incident_code=i.incident_code)=1) AS one_execution, SUM((SELECT COUNT(*) FROM post_mortems p WHERE p.incident_code=i.incident_code)=1) AS one_post_mortem FROM incidents i WHERE i.service_name='phase8-test' AND i.incident_code REGEXP '^P8-$run-[0-9]+$';"
$ledger | Add-Content -Encoding ascii $diagnostics
if ($ledger[-1] -ne ((@($Rounds) * 5) -join "`t")) { throw "Unexpected approval ledger totals: $($ledger[-1])" }
Clear-Fixtures
