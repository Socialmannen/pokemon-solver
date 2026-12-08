param([ValidatePattern('^\d{4}-\d{2}$')][string]$Period = '2026-11', [switch]$AllowRegMcProxy)
$ErrorActionPreference = 'Stop'
$root = Join-Path (Split-Path -Parent $PSScriptRoot) 'runs/league-sources/pokedex'
$revision = 'b1327ba57ea030b1c3a799bafa987d7dbea0043d'
$raw = 'https://raw.githubusercontent.com/cristobalmitchell/pokedex/' + $revision + '/'
$files = @('pokemon_utf8.csv','pokemon_forms.csv','pokemon_stats.csv','moves.csv','pokemon_moves.csv',
  'abilities.csv','pokemon_abilities.csv','natures.csv','type_chart.csv','competitive_tiers.csv',
  'items.csv','version_groups.csv','smogon_usage.csv')
New-Item -ItemType Directory -Force -Path $root,(Join-Path $root 'scripts') | Out-Null
function Get-Source([string]$Url, [string]$Name) {
  $destination = Join-Path $root $Name
  if (!(Test-Path -LiteralPath $destination)) {
    & curl.exe --fail --silent --show-error --retry 2 --max-time 180 $Url --output "$destination.partial"
    if ($LASTEXITCODE -ne 0) { throw "Download failed: $Url" }
    Move-Item -LiteralPath "$destination.partial" -Destination $destination
  }
  @{ file = $Name; url = $Url; sha256 = (Get-FileHash -LiteralPath $destination).Hash.ToLowerInvariant() }
}
$manifest = @(
  foreach ($name in $files) { Get-Source ($raw + 'data/' + $name) $name }
  foreach ($name in @('README.md','DATA_LICENSE.md','dataset-metadata.json')) { Get-Source ($raw + $name) $name }
  foreach ($name in @('build_all.sh','build_competitive.py','build_cover.py','build_media.py','build_metadata.py',
      'build_sqlite.py','build_tables.py','stage_kaggle.py','validate.py')) { Get-Source ($raw + 'scripts/' + $name) ('scripts/' + $name) }
  $base = 'https://www.smogon.com/stats/' + $Period + '/chaos/'
  $index = & curl.exe --fail --silent --show-error --max-time 30 $base
  if ($LASTEXITCODE -ne 0) { throw "Cannot inspect Smogon index: $base" }
  $file = 'gen9championsvgc2026regmd-0.json'
  if (-not ($index -match [regex]::Escape($file))) {
    if (-not $AllowRegMcProxy) { throw "No Reg M-D data in $base. Explicitly allow a Reg M-C proxy if appropriate." }
    $file = 'gen9championsvgc2026regmc-0.json'
  }
  Get-Source ($base + $file) ($Period + '-' + $file)
)
@{ revision = $revision; files = $manifest } | ConvertTo-Json -Depth 4 |
  Set-Content -LiteralPath (Join-Path $root 'sources.json') -Encoding utf8
$manifest.file
