param([Parameter(Mandatory=$true)][string]$InstallDir)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue | Select-Object -First 1
if ($npm) {
  & $npm.Source install --prefix $InstallDir --ignore-scripts --no-audit --no-fund '@openai/codex@latest'
} else {
  $pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $pnpm) { throw 'Neither npm nor pnpm is available on PATH.' }
  & $pnpm.Source --dir $InstallDir add --ignore-scripts '@openai/codex@latest'
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
