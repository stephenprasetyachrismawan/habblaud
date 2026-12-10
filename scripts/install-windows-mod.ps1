# Installs (or updates) the Habblaud Claude Code mod into the Windows Claude Code account,
# copying the marketplace + mod files to a native Windows folder (%USERPROFILE%\.habblaud\mod)
# so Windows Claude Code (CLI & Desktop) loads them reliably without \\wsl.localhost issues,
# and points them to the local Habblaud server (http://127.0.0.1:4747 by default).
#
# Usage (from Windows PowerShell or via `npm run mod:install:windows` in WSL):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-windows-mod.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-windows-mod.ps1 -SourceDir "\\wsl.localhost\Ubuntu-24.04\home\steve\projects\habblaud-fork"
param(
  [string]$SourceDir = "",
  [string]$TargetDir = "$env:USERPROFILE\.habblaud\mod",
  [string]$ClaudeCmd = "claude",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if (-not $SourceDir) {
  $SourceDir = Split-Path -Parent $PSScriptRoot
}

$manifest = Join-Path $SourceDir ".claude-plugin\marketplace.json"
$modSrc = Join-Path $SourceDir "mod"
if (-not (Test-Path $manifest) -or -not (Test-Path $modSrc)) {
  Write-Error "Could not find .claude-plugin\marketplace.json or mod\ in $SourceDir"
  exit 1
}

# Verify Windows Claude CLI
$ver = & $ClaudeCmd --version 2>&1
if ($LASTEXITCODE -ne 0) {
  Write-Error "Windows Claude CLI '$ClaudeCmd' failed: $ver"
  exit 1
}
Write-Host "Windows Claude Code: $ver"
Write-Host "Source: $SourceDir"
Write-Host "Target: $TargetDir"

# Backup Windows settings.json before modifying plugins
$settingsPath = Join-Path $env:USERPROFILE ".claude\settings.json"
if (Test-Path $settingsPath) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $backupPath = "$settingsPath.bak-$stamp"
  if ($DryRun) {
    Write-Host "[dry-run] Would backup $settingsPath -> $backupPath"
  } else {
    Copy-Item -LiteralPath $settingsPath -Destination $backupPath -Force
    Write-Host "Backed up $settingsPath -> $backupPath"
  }
}

# Copy .claude-plugin and mod/ to native Windows path
if ($DryRun) {
  Write-Host "[dry-run] Would sync .claude-plugin and mod/ into $TargetDir"
} else {
  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $env:USERPROFILE ".habblaud\usage") | Out-Null

  $dstPlugin = Join-Path $TargetDir ".claude-plugin"
  $dstMod = Join-Path $TargetDir "mod"
  if (Test-Path $dstPlugin) { Remove-Item -Recurse -Force $dstPlugin }
  if (Test-Path $dstMod) { Remove-Item -Recurse -Force $dstMod }
  Copy-Item -Recurse -Force (Join-Path $SourceDir ".claude-plugin") $dstPlugin
  Copy-Item -Recurse -Force $modSrc $dstMod
  Write-Host "Copied marketplace and mod files to $TargetDir"
}

$plugins = @(
  "habblaud@habblaud",
  "habblaud-permissoes@habblaud",
  "habblaud-mensagens@habblaud"
)

if ($DryRun) {
  Write-Host "[dry-run] Would run: $ClaudeCmd plugin marketplace add $TargetDir"
  foreach ($p in $plugins) {
    Write-Host "[dry-run] Would install/update/enable $p --scope user"
  }
  exit 0
}

# Register/update local marketplace
$ErrorActionPreference = "Continue"
& $ClaudeCmd plugin marketplace add $TargetDir 2>&1 | Out-Host
& $ClaudeCmd plugin marketplace update habblaud 2>&1 | Out-Host

foreach ($p in $plugins) {
  & $ClaudeCmd plugin install $p --scope user 2>&1 | Out-Host
  & $ClaudeCmd plugin enable $p --scope user 2>&1 | Out-Host
  & $ClaudeCmd plugin update $p --scope user 2>&1 | Out-Host
}
$ErrorActionPreference = "Stop"

Write-Host "Done. Habblaud Windows mod installed in $TargetDir (targeting http://127.0.0.1:4747)."
