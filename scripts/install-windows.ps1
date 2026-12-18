#Requires -Version 5.1
<#
.SYNOPSIS
  First-run Windows setup for Hartii Miner (solo or pool mode).
.DESCRIPTION
  Checks Node.js >= 20, runs the interactive config wizard if needed,
  runs `doctor`, and prints copy-paste Stratum lines for your LAN IP.
#>
param(
  [switch]$Pool,
  [string]$QuaiAddress = '',
  [string]$Allow = '192.168.1.0/24',
  [switch]$Start
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

try {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Write-Error 'Node.js 20+ not found. Install it from https://nodejs.org and re-run this script.'
    exit 1
  }
  $verRaw = (& node -v).Trim()
  $major = [int]($verRaw.TrimStart('v').Split('.')[0])
  if ($major -lt 20) {
    Write-Error "Node.js $verRaw is too old. Hartii Miner requires Node.js 20+."
    exit 1
  }
  Write-Host "[OK] Node.js $verRaw" -ForegroundColor Green

  $cfgPath = Join-Path $env:USERPROFILE '.hartii-miner\config.json'
  if (-not (Test-Path $cfgPath)) {
    $initArgs = @('src/cli.mjs', 'init')
    if ($Pool) { $initArgs += '--pool' }
    if ($QuaiAddress) {
      if ($Pool) { $initArgs += @('--pool-address', $QuaiAddress) }
      else { $initArgs += @('--quai', $QuaiAddress) }
      if ($Allow) { $initArgs += @('--allow', $Allow) }
    }
    & node @initArgs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } else {
    Write-Host "[OK] Existing config kept: $cfgPath" -ForegroundColor Cyan
  }

  Write-Host "`nRunning doctor check..." -ForegroundColor Cyan
  & node src/cli.mjs doctor

  $lanIp = '<your-lan-ip>'
  try {
    $ipObj = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
      Select-Object -First 1
    if ($ipObj) { $lanIp = $ipObj.IPAddress }
  } catch { }

  Write-Host "`n=== Point your hardware at $lanIp ===" -ForegroundColor Yellow
  Write-Host "  Bitaxe / Antminer (SHA-256) : stratum+tcp://${lanIp}:3333"
  Write-Host "  Scrypt ASIC                 : stratum+tcp://${lanIp}:3334"
  Write-Host "  GPU (KawPoW)                : stratum+tcp://${lanIp}:3335"
  Write-Host "`nNext steps:" -ForegroundColor Green
  Write-Host "  1) Dry-run verify : node src/cli.mjs start"
  Write-Host "  2) Go live        : node src/cli.mjs start --live --allow $Allow"
  Write-Host "  Or double-click   : start-hartii-miner.bat"

  if ($Start) {
    & node src/cli.mjs start
  }
} finally {
  Pop-Location
}
