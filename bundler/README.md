# Bundler

Pimlico Alto 0.0.21 and the public JSON-RPC proxy for QMS Testnet 2.

## Gas minimums

The proxy reads `packages/userop-gas/limits.json` and rejects a send or estimate whose verification gas, call gas, or pre-verification gas is below that file. A missing or unreadable gas field is rejected too. Every operation, including a rotation proposal or cancel, needs the shared minimum of 90000 pre-verification gas.

## Rollout

Released wallets from v1.1.0 through v1.2.0 sign a rotation proposal with `preVerificationGas` 70000 and a cancel with 60000. Those operations are rejected before they reach the Alto mempool, and the error tells the caller to update to PQ Wallet v1.2.1. A retry from an old wallet signs another one-time leaf.

Move the Render bundler to `main` only after v1.2.1 is released and installed. Testers must update to v1.2.1 before rotating keys.
