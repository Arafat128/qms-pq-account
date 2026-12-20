# Starts the Pimlico Alto bundler for QMS Testnet 2 (EntryPoint v0.7), bound to 127.0.0.1 only (loopback.mjs).
# The executor key is read from the project .env (BUNDLER_EXECUTOR_PRIVATE_KEY) into this process only; it is never printed.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root ".env"
if (-not (Test-Path $envFile)) { throw "Missing .env (see .env.example)" }
$line = Select-String -Path $envFile -Pattern '^BUNDLER_EXECUTOR_PRIVATE_KEY=' | Select-Object -First 1
if (-not $line) { throw "BUNDLER_EXECUTOR_PRIVATE_KEY is not set in .env" }
$key = $line.Line.Substring($line.Line.IndexOf('=') + 1).Trim()
$env:ALTO_EXECUTOR_PRIVATE_KEYS = $key
$env:ALTO_UTILITY_PRIVATE_KEY = $key
Remove-Variable key, line
Set-Location (Join-Path $root "bundler")
if (-not (Test-Path "node_modules")) { npm install --silent }
node --import ./loopback.mjs ./node_modules/@pimlico/alto/esm/cli/alto.js --config alto.config.json @args
