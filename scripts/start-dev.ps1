param(
  [string]$ClientHost = '127.0.0.1',
  [int]$ClientPort = 3001
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$serverDir = Join-Path $root 'server'

Write-Host 'Building the server...' -ForegroundColor Cyan
npm.cmd --prefix $serverDir run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$server = Start-Process -FilePath 'node.exe' -ArgumentList 'dist/src/app.js' -WorkingDirectory $serverDir -WindowStyle Hidden -PassThru
try {
  Write-Host 'Attu server: http://127.0.0.1:3000' -ForegroundColor Green
  Write-Host "Attu client: http://${ClientHost}:$ClientPort" -ForegroundColor Green
  npm.cmd --prefix (Join-Path $root 'client') run start '--' '--host' $ClientHost '--port' $ClientPort
  exit $LASTEXITCODE
}
finally {
  if ($server -and -not $server.HasExited) {
    Stop-Process -Id $server.Id -Force
  }
}
