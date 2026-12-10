# qms-pq-account

A post-quantum-only ERC-4337 smart account for **QMS Testnet 2** (chain id 19480). The account has no ECDSA
owner at all: every UserOperation is authorized by an **LMS hash-based signature** (RFC 8554 / NIST SP 800-208,
`LMS_SHA256_M32_H10` + `LMOTS_SHA256_N32_W4`). Security rests only on SHA-256.

Status: **phase 1 (feasibility) complete.** Signer, verifier, account, tests and gas benchmarks work locally and the
verifier's gas has been measured against the live QMS Testnet 2 RPC. Validation stays well under the ERC-7562
`MAX_VERIFICATION_GAS` limit of 500,000, so a standard shared-mempool bundler can carry these operations.

## Contents

| Path | What it is |
|---|---|
| `src/LMSVerifier.sol` | Gas-optimized RFC 8554 verifier (SHA-256 precompile, in-place hash chains) |
| `src/LMSVerifierRef.sol` | Readable reference verifier; the "before" baseline, differential-tested against the optimized one |
| `src/PQAccount.sol` | ERC-4337 account (EntryPoint v0.7) validated only by LMS |
| `src/LMSVerifierHarness.sol` | External wrapper used for benchmarks |
| `script/GasProbe.sol` | Read-only gas probe for live nodes (works through `eth_call`) |
| `signer/` | TypeScript LMS keygen, signer and stateful keystore, plus the node benchmark |
| `test/` | Foundry tests (signatures come from the real TypeScript signer via `ffi`) |

## Design

### Parameters

* LMS-H10: 1,024 one-time leaves per key. LMOTS-W4: 67 hash chains of length 15. n = m = 32 bytes.
* Signature: 2,508 bytes (`q | lmotsType | C | y[67] | lmsType | path[10]`). Public key: `I` (16 bytes) and the Merkle root.
* The signed message is the 32-byte `userOpHash`.

### Signer (`signer/`)

* RFC 8554 Appendix A key derivation from a 32-byte seed; the full Merkle tree (public) is cached next to the key.
* **One-time-key safety off chain.** `reserve()` advances and fsyncs the next leaf index to disk before any signature
  exists; `sign(q, msg)` records `q -> msg` on disk before releasing the signature, and refuses to sign a used leaf
  for a different message (an identical message gets the identical, deterministic signature back). A lock file stops
  two signers running at once, an exhausted key refuses to sign, and a live key's state can never be reset.
* **Randomizer grinding (optional).** The signer may try several values of the LMOTS randomizer `C` and keep the
  one that leaves the verifier the fewest hash-chain steps. This only changes which valid signature is produced; a
  forger gains nothing, since grinding reveals chain values closer to the public key.

```bash
cd signer && npm install
node src/cli.ts keygen --dir keys/main          # prints the public key only
node src/cli.ts reserve --dir keys/main         # -> q (persisted before use)
node src/cli.ts sign --dir keys/main --q <q> --msg 0x<userOpHash> --grind 256
```

Keys live in `signer/keys/`, which is gitignored. The committed `test/fixtures/lms-testkey` is a **test-only key with a
publicly known seed**; never use it for funds.

### Leaf-to-nonce binding (on chain)

ERC-4337 v0.7 nonces are `key (192 bits) | sequence (64 bits)`, and the EntryPoint enforces each key's sequence.
`PQAccount` requires

```
userOp.nonce == ((keyEpoch << 32) | q) << 64      // nonce key encodes the leaf, sequence must be 0
```

where `q` is the leaf index inside the signature. Consequences:

* Each leaf can be accepted **at most once**: after it is used, that nonce key's sequence is 1, so any second
  operation for the same leaf fails (`AA25`), and a bumped sequence fails the binding check (`AA24`).
* Leaves can be **skipped**. If a signed operation is dropped, the signer moves on to the next leaf and the account is
  never stuck waiting for a nonce.
* `rotateKey(I, root)` (only callable by the account itself, i.e. through an LMS-signed operation) increments
  `keyEpoch`, so a new key's leaves never collide with nonce keys the old key already consumed.
* `validateUserOp` returns `SIG_VALIDATION_FAILED` for a bad signature instead of reverting, as ERC-4337 requires,
  and only touches the account's own storage, as ERC-7562 allows.

## Correctness

* **RFC 8554 test vectors** (Appendix F, both test cases): HSS signatures verify, Appendix A key generation
  reproduces both published public keys (including the H10/W4 top-level tree), and signing with the RFC's `C` at
  `q = 3` reproduces the published LMOTS signature byte for byte.
* **Signer tests:** 17 passing (vectors plus keystore state rules).
* **Verifier tests:** valid signatures pass at the first, middle and last leaves; tampered signature bytes, tampered
  hash, wrong type codes, wrong length, out-of-range leaf and wrong key all fail; a fuzz test checks that random
  signatures never verify. The optimized and reference verifiers must agree on every case.
* **Account tests** (real EntryPoint v0.7 `handleOps`): valid operation executes; reused leaf, replay, bumped
  sequence, leaf/nonce mismatch, tampered signature and tampered operation all fail; key rotation works and is
  self-only.

```bash
forge test                      # needs Node >= 22.18 on PATH (ffi signer)
cd signer && npm test
```

## Gas

All figures are execution gas measured in this repo unless marked *published*. `grind` is the number of `C`
candidates the signer tries per signature.

### Measured

| Metric | grind 1 (mean / min / max / p95) | grind 256 (mean / min / max / p95) |
|---|---|---|
| Optimized verifier, local, N=64 | 156,835 / 137,927 / 185,987 / 173,992 | 129,917 / 121,897 / 137,927 / 133,942 |
| Reference verifier, local, N=64 (before optimization) | 478,120 / 426,351 / 558,410 / 525,247 | 404,521 / 382,714 / 426,351 / 415,446 |
| `validateUserOp` frame (what `verificationGasLimit` covers), node, N=32 | 164,610 / 135,318 / 187,373 / 179,393 | 135,448 / 123,313 / 139,343 / 139,343 |
| Full `handleOps` tx (1 op, incl. 21k + calldata), node, N=32 | 301,346 / 271,428 / 329,474 / 323,435 | 275,487 / 263,316 / 283,389 / 283,375 |
| **Optimized verifier on QMS Testnet 2**, N=8 | 158,478 / 145,957 / 182,022 / 182,022 | 130,443 / 125,932 / 133,952 / 133,952 |
| **`validateUserOp` frame on QMS Testnet 2**, N=8 | 163,869 / 151,348 / 187,413 / 187,413 | 135,834 / 131,323 / 139,343 / 139,343 |

How it was measured:

* Verifier rows: Foundry (`test/Gas.t.sol`), measured inline with `gasleft()` by `script/GasProbe.sol`.
* `validateUserOp` and `handleOps` rows: `signer/bench/bench.ts` on a local Anvil node, using exact call-frame gas
  from `debug_traceCall` (`callTracer`) and real transaction receipts.
* QMS rows: the same probe run through `eth_call` against `https://rpc.testnet.qms.finance` with a state override
  (no deployment). Verifier gas on QMS matched the local node sample for sample. The QMS `validateUserOp` figure
  subtracts the probe's measured 5,202 gas CALL overhead.

### Worst case and the 500k cap

Verifier cost is linear in the number of hash-chain steps: about **21.8k + 267 gas per step**. The maximum possible
number of steps for a signature of the right length is 990 (all 64 message digits zero), so:

* Optimized verifier, any input: **≤ ~286k**. `validateUserOp` adds about 5.4k: **≤ ~292k**.
* Against the 500,000 cap that leaves **≥ ~208k (≥ 41%)** of headroom in the worst case, and about 313k at the
  measured grind-1 maximum (187k).
* With `grind 256` the observed maximum drops to 139k. Grinding lowers typical cost; the worst-case bound above holds
  regardless.

Calldata is the other cost: each 2,508-byte signature adds roughly 40k gas to the bundle transaction. That is paid
through `preVerificationGas`, not counted against the verification limit.

### Published comparisons (not measured here)

| Scheme / implementation | Verification gas | Source |
|---|---|---|
| LMS-H10/W4, preprint implementation | ~269k mean, ~430k worst case (*published*) | arXiv 2611.08108 |
| ML-DSA-44, ZKNoxHQ ETHDILITHIUM | ~0.93M–1.2M (*published*) | github.com/ZKNoxHQ/ETHDILITHIUM |
| Falcon-512, ZKNoxHQ ETHFALCON (audited) | ~3.8M (*published*) | github.com/ZKNoxHQ/ETHFALCON |
| Falcon-512, ETHFALCON experimental `ZKNOX_falcon8` branch | ~447k, unaudited (*published*) | github.com/ZKNoxHQ/ETHFALCON |

The ZKNOX verifiers were not run locally, so these are quoted as published, not compared head to head.

## Trade-offs

* **Stateful keys.** Safety depends on never reusing a leaf. The signer enforces it on disk and the account enforces
  it on chain, but a restored backup of an old `state.json` could still lead to reuse. Back up keys only together
  with an append-only state log.
* **1,024 signatures per key.** Rotate before exhaustion with `rotateKey`. Larger trees (H15, H20) or a two-level HSS
  key raise the limit at the cost of larger signatures.
* **Signature size.** 2.5 KB per operation, which is the main cost on the calldata side.

## Licenses

* `src/LMSVerifier.sol`, `src/LMSVerifierRef.sol`, `src/LMSVerifierHarness.sol`, `script/`, `signer/`: MIT.
* `src/PQAccount.sol` and the tests that use the EntryPoint: GPL-3.0, because they build on eth-infinitism
  `account-abstraction` v0.7.0 (GPL-3.0).
* Dependencies: OpenZeppelin Contracts v5.0.2 (MIT), forge-std (MIT/Apache-2.0), viem (MIT).
* No code was copied from other LMS implementations. The arXiv 2611.08108 preprint's code (MIT) was only consulted
  for its published gas figures.

## Network

| | |
|---|---|
| Network | QMS Testnet 2 |
| Chain ID | 19480 |
| RPC | https://rpc.testnet.qms.finance |
| Explorer | https://testnet.qmsscan.io |
| Faucet | https://faucet.testnet.qms.finance |

Deployer keys go in `.env` (see `.env.example`; the real file is gitignored). Use a fresh testnet-only key.

## Next steps

1. Fund the deployer from the faucet, deploy `LMSVerifierHarness` and `PQAccount`, and verify them on the explorer.
2. Deploy EntryPoint v0.7 at its canonical address through the CREATE2 deployer, plus a CREATE2 account factory.
3. Run an open-source ERC-4337 bundler against QMS with a 300k verification limit and send a live operation.
4. A small demo UI that keeps the LMS signer on the user's machine.
