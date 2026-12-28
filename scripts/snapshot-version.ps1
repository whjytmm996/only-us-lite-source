param(
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$Label,
  [string]$ProjectRoot = (Split-Path -Parent $PSScriptRoot),
  [string]$OutRoot = 'versions'
)

$ErrorActionPreference = 'Stop'
Set-Location $ProjectRoot

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$snapshot = "$Version-$Label-$stamp"
$outDir = Join-Path (Join-Path $ProjectRoot $OutRoot) $snapshot
New-Item -ItemType Directory -Path $outDir -Force | Out-Null

$sourceZip = Join-Path $outDir 'source.zip'
$distZip = Join-Path $outDir 'dist.zip'

$sourcePaths = @(
  'src',
  'public',
  'scripts',
  'functions',
  'workers',
  'db',
  'docs',
  'package.json',
  'package-lock.json',
  'README.md',
  'index.html',
  'vite.config.ts',
  'tsconfig.json',
  'tsconfig.app.json',
  'tsconfig.node.json',
  'wrangler.jsonc',
  '.gitignore',
  '.oxlintrc.json'
) | Where-Object { Test-Path (Join-Path $ProjectRoot $_) }

Compress-Archive -Path $sourcePaths -DestinationPath $sourceZip -Force
Compress-Archive -Path (Join-Path $ProjectRoot 'dist') -DestinationPath $distZip -Force

$sourceHash = (Get-FileHash -LiteralPath $sourceZip -Algorithm SHA256).Hash.ToLowerInvariant()
$distHash = (Get-FileHash -LiteralPath $distZip -Algorithm SHA256).Hash.ToLowerInvariant()

$assets = @()
Get-ChildItem -Path (Join-Path $ProjectRoot 'dist\assets') -File -ErrorAction SilentlyContinue |
  Sort-Object Name |
  ForEach-Object {
    $assets += [ordered]@{
      name = $_.Name
      bytes = $_.Length
      sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
  }

$manifest = [ordered]@{
  version = $Version
  label = $Label
  snapshot = $snapshot
  createdAt = (Get-Date).ToString('o')
  project = $ProjectRoot
  source = [ordered]@{ file = 'source.zip'; bytes = (Get-Item -LiteralPath $sourceZip).Length; sha256 = $sourceHash }
  dist = [ordered]@{ file = 'dist.zip'; bytes = (Get-Item -LiteralPath $distZip).Length; sha256 = $distHash }
  assets = $assets
  note = 'Source archive excludes .env.local, node_modules, dist, .tmp and prior version snapshots.'
}

$manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $outDir 'manifest.json') -Encoding utf8

Write-Output $outDir
