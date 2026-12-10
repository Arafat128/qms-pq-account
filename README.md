# qms-pq-account

A post-quantum-only ERC-4337 smart account for **QMS Testnet 2** (chain id 19480). The account has no ECDSA
owner at all: every UserOperation is authorized by an **LMS hash-based signature** (RFC 8554 / NIST SP 800-208,
`LMS_SHA256_M32_H10` + `LMOTS_SHA256_N32_W4`). Security rests only on SHA-256.

Status: **phase 1 complete and live on QMS Testnet 2.** EntryPoint v0.7 sits at its canonical address, the account
is deployed counterfactually through a factory, and LMS-signed UserOperations execute on chain. Validation stays well under the ERC-7562
`MAX_VERIFICATION_GAS` limit of 500,000, so a standard shared-mempool bundler can carry these operations.

## Live on QMS Testnet 2

All contracts are verified on the explorer. Full record: `deployments/qms-testnet.json`.

| Contract | Address |
|---|---|
| EntryPoint v0.7 (canonical) | [`0x0000000071727De22E5E9d8BAf0edAc6f37da032`](https://testnet.qmsscan.io/address/0x0000000071727De22E5E9d8BAf0edAc6f37da032) |
| PQAccountFactory | [`0x63bc2009bf6bc07fdc1aeeae04ffbf827104d374`](https://testnet.qmsscan.io/address/0x63bc2009bf6bc07fdc1aeeae04ffbf827104d374) |
| PQAccount | [`0x250f68dB767E643884949c5E68d30f145f2E8356`](https://testnet.qmsscan.io/address/0x250f68dB767E643884949c5E68d30f145f2E8356) |
| LMSVerifierHarness | [`0x935f540305094f125078bc0d2dbf5681e67b0eda`](https://testnet.qmsscan.io/address/0x935f540305094f125078bc0d2dbf5681e67b0eda) |

* **EntryPoint** was deployed through the deterministic CREATE2 deployer (`0x4e59b448…`) with the canonical salt and
  the exact init code of the Ethereum mainnet deployment, so it has the same address as on every other chain. Its
  source verifies as a full match from eth-infinitism `account-abstraction` v0.7.0 (solc 0.8.23, via-IR, 1,000,000
  runs, `paris`); the compiler input is in `deployments/canonical/`.
* **PQAccount** uses a dedicated LMS key generated for testnet (public key in the deployment record). Its keystore is
  kept outside version control.

### Live UserOperations

Sent through `EntryPoint.handleOps`, with the deployer acting as the bundler. Each is signed with a fresh LMS leaf.

| # | Operation | Leaf | Transaction | Receipt gas | UserOp `actualGasUsed` |
|---|---|---|---|---|---|
| 1 | Deploy account via `initCode` + transfer 0.001 QMS | 0 | [`0x19a6c44d…`](https://testnet.qmsscan.io/tx/0x19a6c44d84348b6362cdd8f532f9be8da5f5c7a897310d720483102df5a7c6c1) | 1,206,358 | 1,210,181 |
| 2 | No-op call | 1 | [`0x2f2e9b5f…`](https://testnet.qmsscan.io/tx/0x2f2e9b5f7dd13c3eb822f48da20d93049a21cf2bb9e128a12921dabac187d49f) | 259,667 | 265,608 |
| 3 | Batch: transfer 0.0005 QMS + no-op | 2 | [`0x329f2db6…`](https://testnet.qmsscan.io/tx/0x329f2db6f078c52e1cdcf285ca65cd03fdff709aad4afa20b8bac27345a9524d) | 270,346 | 273,676 |

* Operation 1 includes deploying the account (about 0.95M gas). A regular LMS-signed operation on an existing account
  costs about **260–270k gas for the whole transaction**, including the 2.5 KB signature's calldata.
* `eth_estimateGas` for a standalone verifier call on QMS with the same signatures: 195,876 / 199,915 / 199,867 for the
  whole transaction (21k intrinsic and ~40k calldata included), consistent with the ~135k verifier execution above.
* **Leaf reuse is rejected** (checked with `eth_call`, no gas spent): replaying operation 2 fails with
  `AA25 invalid account nonce`; reusing leaf 1 with a bumped nonce sequence fails with `AA24 signature error`; and the
  signer refuses to sign leaf 1 again for a different message.

Reproduce (needs a funded testnet key in `.env`):

```bash
forge build && cd signer && node scripts/qms-live.ts
```

## Contents

| Path | What it is |
|---|---|
| `src/LMSVerifier.sol` | Gas-optimized RFC 8554 verifier (SHA-256 precompile, in-place hash chains) |
| `src/LMSVerifierRef.sol` | Readable reference verifier; the "before" baseline, differential-tested against the optimized one |
| `src/PQAccount.sol` | ERC-4337 account (EntryPoint v0.7) validated only by LMS |
| `src/PQAccountFactory.sol` | CREATE2 factory for counterfactual deployment via `initCode` |
| `src/LMSVerifierHarness.sol` | External wrapper used for benchmarks |
| `script/GasProbe.sol` | Read-only gas probe for live nodes (works through `eth_call`) |
| `signer/` | TypeScript LMS keygen, signer and stateful keystore, plus the node benchmark |
| `test/` | Foundry tests (signatures come from the real TypeScript signer via `ffi`) |
| `signer/scripts/qms-live.ts` | Idempotent testnet deployment and live UserOperation run |
| `deployments/` | Deployed addresses and transactions, plus the canonical EntryPoint init code and compiler input |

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

1. Run an open-source ERC-4337 bundler (Alto or Rundler) against QMS with a 300k verification limit, so operations
   flow through a public mempool instead of a self-bundled `handleOps`.
2. A small demo UI that keeps the LMS signer on the user's machine and shows each operation's leaf and gas.
3. Key lifecycle: rotation before the 1,024 leaves run out, and an append-only backup of signer state.
