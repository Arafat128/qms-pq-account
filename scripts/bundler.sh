#!/usr/bin/env bash
# Starts the Pimlico Alto bundler for QMS Testnet 2 (EntryPoint v0.7), bound to 127.0.0.1 only (loopback.mjs). Reads BUNDLER_EXECUTOR_PRIVATE_KEY from .env.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
key="$(grep -E '^BUNDLER_EXECUTOR_PRIVATE_KEY=' "$root/.env" | head -1 | cut -d= -f2-)"
[ -n "$key" ] || { echo "BUNDLER_EXECUTOR_PRIVATE_KEY is not set in .env" >&2; exit 1; }
export ALTO_EXECUTOR_PRIVATE_KEYS="$key" ALTO_UTILITY_PRIVATE_KEY="$key"
unset key
cd "$root/bundler"
[ -d node_modules ] || npm install --silent
exec node --import ./loopback.mjs ./node_modules/@pimlico/alto/esm/cli/alto.js --config alto.config.json "$@"
