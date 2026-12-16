# EIP-7623 on QMS Testnet 2

**Verdict: active.** Checked read-only on 2026-12-17 (UTC+6) against the public RPC (chain id 19480). No transaction was sent.

## Evidence

1. `eth_estimateGas` for a plain call to `0x…dEaD` with only calldata. Every estimate tracks the EIP-7623 floor
   (21000 + 10 × tokens, where tokens = zero bytes + 4 × non-zero bytes), not the old cost (21000 + 4 per zero and
   16 per non-zero byte). Geth's estimator adds up to about 1.4% on top.

| Calldata | Pre-7623 cost | EIP-7623 floor | eth_estimateGas |
|---|---|---|---|
| 1,000 non-zero bytes | 37,000 | 61,000 | 61,825 |
| 1,000 zero bytes | 25,000 | 31,000 | 31,352 |
| 10,000 non-zero bytes | 181,000 | 421,000 | 425,509 |
| 10,000 zero bytes | 61,000 | 121,000 | 122,063 |
| 40,000 non-zero bytes | 661,000 | 1,621,000 | 1,635,032 |
| 40,000 zero bytes | 181,000 | 421,000 | 425,509 |

2. `eth_call` with 10,000 non-zero bytes: with `gas` 300,000 (above the old 181,000, below the 421,000 floor) it fails
   with `intrinsic gas too low`; with 450,000 it succeeds. The node enforces the floor as part of intrinsic gas.
3. The latest block header carries `requestsHash` (EIP-7685) and Cancun's `blobGasUsed` / `excessBlobGas`, and the Prague system
   contracts are deployed (EIP-2935 history contract and EIP-7002 withdrawal-request contract have code). EIP-7623 ships in the same Prague fork.
4. `web3_clientVersion` reports `Geth/v10.0.0/drpc` (an RPC proxy label, not the node version); `eth_config` is not exposed (HTTP 400).

## What the wallet does with it

- The core always assumes the floor (`CHAIN_HAS_EIP7623 = true` in wallet-core constants): `fitEip7623Floor` raises
  `verificationGasLimit` until even the lowest bundle gas limit Alto can set covers the bundle transaction's floor, and
  `bundlerTxGasBound` never reports less than the floor. On a chain without EIP-7623 this only costs a higher limit, which
  EntryPoint v0.7 does not charge unless used, so the math is safe either way.
- Cancel (440k gas) and propose (570k gas) bundles carry about 3 KB of calldata. Their floor is far below their execution gas, so
  the fit leaves them unchanged (tested in `r5gas.test.ts`).

Raw replies: `eip7623-testnet2.json` next to this file.
