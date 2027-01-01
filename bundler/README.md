# Bundler

Pimlico Alto 0.0.21 and the public JSON-RPC proxy for QMS Testnet 2.

## Gas minimums

The proxy reads `packages/userop-gas/limits.json` and rejects a send or estimate whose verification gas, call gas, or pre-verification gas is below that file. A missing or unreadable gas field is rejected too.

Released wallets from v1.1.0 through v1.2.0 sign a rotation proposal with `preVerificationGas` 70000 and a cancel with 60000, and they bind the one-time leaf before submit. Until those wallets are phased out, a direct `proposeKeyRotation` or `cancelKeyRotation` call may use `preVerificationGas` of 60000 or more. Every other operation still needs the shared minimum of 90000. Remove that allowance after the old wallets are gone.
