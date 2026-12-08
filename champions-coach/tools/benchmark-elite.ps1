[CmdletBinding()]
param(
    [string]$Python = 'python',
    [ValidateSet('none', 'cuda', 'directml')][string]$Gpu = 'none',
    [int[]]$Workers = @(1, 2, 4, 8, 12, 16),
    [int[]]$TorchThreads = @(1, 2, 4, 8),
    [int[]]$Batches = @(32, 64),
    [ValidateRange(4, 100000)][int]$Pairs = 32,
    [ValidateRange(1, 20)][int]$Trials = 2,
    [string]$Output = ('runs/elite-gpu/benchmark-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
)

$ErrorActionPreference = 'Stop'
if (($Workers | Where-Object { $_ -lt 1 -or $_ -gt 16 }) -or
    ($TorchThreads | Where-Object { $_ -lt 1 }) -or ($Batches | Where-Object { $_ -lt 1 })) {
    throw 'Worker counts must be 1–16 and thread/batch counts positive.'
}
Set-Location (Split-Path -Parent $PSScriptRoot)
$Python = (Get-Command $Python -ErrorAction Stop).Source
if (Test-Path -LiteralPath $Output) { throw "Benchmark output already exists: $Output" }
New-Item -ItemType Directory -Path $Output | Out-Null
$report = Join-Path $Output 'metrics.jsonl'

function Run-Case([string]$Tool, [string[]]$Arguments, [hashtable]$Settings) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $rows = & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Benchmark command failed: $($Arguments -join ' ')" }
    $timer.Stop()
    $entry = @{
        settings = $Settings
        wallSeconds = $timer.Elapsed.TotalSeconds
        output = @($rows | ForEach-Object { $_ | ConvertFrom-Json })
    } | ConvertTo-Json -Depth 12 -Compress
    Add-Content -LiteralPath $report -Encoding utf8 -Value $entry
    Write-Output $entry
}

$data = Join-Path $Output 'positions.jsonl'
Run-Case 'bun' @('run', 'tools/export-elite.ts', $data, "$Pairs", "$($Workers[0])", '60419') @{ stage = 'dataset' }
$expected = (Get-Content -LiteralPath $data -TotalCount 1) | ConvertFrom-Json
for ($trial = 1; $trial -le $Trials; $trial++) {
    foreach ($count in ($Workers | Sort-Object -Unique)) {
        $export = Join-Path $Output "positions-w$count-t$trial.jsonl"
        Run-Case 'bun' @('run', 'tools/export-elite.ts', $export, "$Pairs", "$count", '60419') @{
            stage = 'simulation-export'; workers = $count; trial = $trial
        }
        if ((Get-FileHash -LiteralPath $export).Hash -ne (Get-FileHash -LiteralPath $data).Hash) {
            throw "Showdown export differs by worker count. Catalog: $($expected.teamPool)"
        }
        Remove-Item -LiteralPath $export
    }
    foreach ($batch in ($Batches | Sort-Object -Unique)) {
        $devices = @('cpu')
        if ($Gpu -ne 'none') { $devices += $Gpu }
        foreach ($device in $devices) {
            foreach ($threads in ($TorchThreads | Sort-Object -Unique)) {
                $checkpoint = Join-Path $Output "model-$device-b$batch-t$threads-r$trial.pt"
                Run-Case $Python @('tools/train-elite.py', $data, $checkpoint, '--device', $device,
                    '--batch', "$batch", '--cpu-threads', "$threads", '--epochs', '2') @{
                    stage = 'network'; device = $device; batch = $batch; threads = $threads; trial = $trial
                }
                Remove-Item -LiteralPath $checkpoint
            }
        }
    }
}
