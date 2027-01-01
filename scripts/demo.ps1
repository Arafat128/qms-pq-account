# Builds the demo UI and starts the local signer service on http://127.0.0.1:8790 (start the bundler first).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location (Join-Path $root "web")
if (-not (Test-Path "node_modules")) { npm install --silent }
$env:VITE_ENABLE_DEMO = "1"
npm run build
Set-Location (Join-Path $root "signer")
node service/server.ts
