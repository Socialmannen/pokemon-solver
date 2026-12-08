param([string]$Python = 'python')
$ErrorActionPreference = 'Stop'
$root = Join-Path (Split-Path -Parent $PSScriptRoot) 'runs/league-sources/pokedex'
$stage = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Get-ChildItem -LiteralPath $root -Filter '*.csv' -File | ForEach-Object {
  $link = Join-Path $stage $_.Name
  if (!(Test-Path -LiteralPath $link)) { New-Item -ItemType HardLink -Path $link -Target $_.FullName | Out-Null }
}
& $Python (Join-Path $root 'scripts/build_sqlite.py')
exit $LASTEXITCODE
