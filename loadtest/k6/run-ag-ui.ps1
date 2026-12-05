param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-z0-9-]{1,16}$')][string]$RunId,
    [int[]]$Vus = @(10, 50, 100, 200),
    [string]$Duration = '20s',
    [switch]$Direct,
    [switch]$Trace
)

$ErrorActionPreference = 'Stop'
$env:PHASE8_VARIANT = 'after'
$base = Join-Path $PSScriptRoot 'compose.yaml'
$overlay = Join-Path $PSScriptRoot 'compose.ag-ui.yaml'
$compose = @('compose', '-f', $base, '-f', $overlay)
$work = Join-Path $PSScriptRoot 'work'
$results = Join-Path $PSScriptRoot '../../docs/eval/results/k6'
New-Item -ItemType Directory -Force $work, $results | Out-Null
if ($Trace -and $Direct) { throw 'The trace measures the normal Caddy path.' }
if ($Trace) { $compose += @('-f', (Join-Path $PSScriptRoot 'compose.trace.yaml')) }

function Invoke-Docker {
    docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker exit code $LASTEXITCODE" }
}

function Invoke-Test([string]$Label, [string]$Test, [string[]]$Vars) {
    if (Test-Path -LiteralPath (Join-Path $results "$Label.json")) { throw "Run ID already used: $Label" }
    docker @compose run --rm --no-deps -e K6_CSV_TIME_FORMAT=unix_nano @Vars k6 run --quiet `
        --summary-export "/results/$Label.json" --out "csv=/work/$Label.csv.gz" "/scripts/$Test.js"
    if ($LASTEXITCODE -eq 99 -and !$Trace) {
        Write-Warning "SSE thresholds crossed for $Label. Raw results retained."
    } elseif ($LASTEXITCODE -ne 0) {
        throw "k6 exit code $LASTEXITCODE ($Label)"
    }
}

if ($Trace) {
    # Recreate the collector and instrumented processes so each capture starts with empty files.
    Invoke-Docker @compose up -d --wait --force-recreate otel caddy fake-external
} else {
    Invoke-Docker @compose up -d --wait caddy fake-external
}
Invoke-Docker @compose cp (Join-Path $PSScriptRoot 'ag-ui-seed.sql') mysql:/tmp/phase8-ag-ui.sql
Invoke-Docker @compose exec -T mysql sh -ec 'mysql --default-character-set=utf8mb4 -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" < /tmp/phase8-ag-ui.sql'

if ($Trace) {
    try {
        Invoke-Test "protocol-$RunId-1" e2e-protocol-breakdown @('-e', 'VUS=1', '-e', 'ITERATIONS=40')
        Invoke-Test "protocol-$RunId-25" e2e-protocol-breakdown @('-e', 'VUS=25', '-e', 'ITERATIONS=3')
    } finally {
        # Flush Python capture buffers and the Java batch span exporter before stopping the collector.
        Invoke-Docker @compose stop supervisor-agent log-analyzer-agent remediation-agent backend
        Invoke-Docker @compose stop otel
    }
    Get-ChildItem -LiteralPath $work -Filter 'protocol-*.jsonl' | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $work "$RunId-$($_.Name)")
    }
} else {
    $route = if ($Direct) { 'direct' } else { 'caddy' }
    $endpoint = if ($Direct) { 'http://supervisor-agent:8000' } else { 'http://caddy' }
    foreach ($level in $Vus) {
        $label = "sse-$RunId-$route-$level"
        $containers = @('backend', 'log-analyzer-agent', 'remediation-agent', 'supervisor-agent', 'redis', 'caddy', 'mysql') |
            ForEach-Object { "incident-ops-phase8-$_-1" }
        $monitor = Start-Job -ArgumentList (,$containers) -ScriptBlock {
            param([string[]]$Names)
            while ($true) {
                $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' @Names |
                    ForEach-Object { "$stamp,$_" }
                Start-Sleep -Seconds 2
            }
        }
        try {
            Invoke-Test $label ag-ui-sse-stream @('-e', "VUS=$level", '-e', "DURATION=$Duration", '-e', "RUN_ID=$label", '-e', "PHASE8_AGUI_URL=$endpoint")
        } finally {
            Stop-Job $monitor
            $stats = Join-Path $results "$label-cpu.csv"
            'timestamp_ms,container,cpu,memory' | Set-Content -Encoding ascii $stats
            Receive-Job $monitor | Add-Content -Encoding ascii $stats
            Remove-Job $monitor
        }
    }
}
