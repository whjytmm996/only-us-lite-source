param(
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$SnapshotDir,
  [string]$BaseUrl = '',
  [string]$PreviewUrl = '',
  [string]$ProjectRoot = (Split-Path -Parent $PSScriptRoot)
)

$ErrorActionPreference = 'Stop'
Set-Location $ProjectRoot

if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
  throw 'BaseUrl is required, for example: -BaseUrl https://your-project.pages.dev'
}

$indexPath = Join-Path $ProjectRoot 'dist\index.html'
$localHtml = Get-Content -LiteralPath $indexPath -Raw
$localAssets = [regex]::Matches($localHtml, 'assets/[^"'']+') | ForEach-Object { $_.Value } | Select-Object -Unique

if ($localAssets.Count -eq 0) { throw 'No local assets referenced by dist/index.html.' }

$prodResponse = Invoke-WebRequest -UseBasicParsing "$BaseUrl/" -Headers @{ 'Cache-Control' = 'no-cache' }
$prodAssets = [regex]::Matches($prodResponse.Content, 'assets/[^"'']+') | ForEach-Object { $_.Value } | Select-Object -Unique

$assetChecks = @()
foreach ($asset in $localAssets) {
  $localPath = Join-Path (Join-Path $ProjectRoot 'dist') ($asset -replace '/', '\')
  if (-not (Test-Path -LiteralPath $localPath)) { throw "Local asset missing: $asset" }
  $localHash = (Get-FileHash -LiteralPath $localPath -Algorithm SHA256).Hash.ToLowerInvariant()

  $tmpFile = Join-Path $env:TEMP ('onlyus-cloud-' + [IO.Path]::GetFileName($asset))
  Invoke-WebRequest -UseBasicParsing "$BaseUrl/$asset" -OutFile $tmpFile
  $prodHash = (Get-FileHash -LiteralPath $tmpFile -Algorithm SHA256).Hash.ToLowerInvariant()
  Remove-Item -LiteralPath $tmpFile -Force -ErrorAction SilentlyContinue

  $assetChecks += [ordered]@{
    asset = $asset
    localSha256 = $localHash
    productionSha256 = $prodHash
    same = ($localHash -eq $prodHash)
  }
}

$versionBody = (Invoke-WebRequest -UseBasicParsing "$BaseUrl/version.json").Content | ConvertFrom-Json

$sameAll = ($prodAssets.Count -eq $localAssets.Count) -and ($assetChecks | Where-Object { -not $_.same }).Count -eq 0
$result = [ordered]@{
  version = $Version
  checkedAt = (Get-Date).ToString('o')
  baseUrl = $BaseUrl
  previewUrl = if ($PreviewUrl) { $PreviewUrl } else { $null }
  localAssets = @($localAssets)
  productionAssets = @($prodAssets)
  assets = @($assetChecks)
  productionVersionJson = $versionBody
  localAndCloudSame = [bool]$sameAll
}

$result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $SnapshotDir 'cloud-verification.json') -Encoding utf8
if (-not $sameAll) { throw 'Local and cloud assets differ.' }
Write-Output ('CLOUD_VERIFIED ' + $SnapshotDir)
