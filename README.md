# qms-pq-account

A post-quantum-only ERC-4337 smart account for **QMS Testnet 2** (chain id 19480). The account has no ECDSA
owner at all: every UserOperation is authorized by an **LMS hash-based signature** (RFC 8554 / NIST SP 800-208,
`LMS_SHA256_M32_H10` + `LMOTS_SHA256_N32_W4`). Security rests only on SHA-256.

Status: **live on QMS Testnet 2, with a real bundler and a demo app.** EntryPoint v0.7 sits at its canonical
address, the account is deployed counterfactually through a factory, and LMS-signed UserOperations flow through an
open-source ERC-4337 bundler (Pimlico Alto) via `eth_sendUserOperation`. Validation stays well under the ERC-7562
`MAX_VERIFICATION_GAS` limit of 500,000; the bundler runs with a 300k verification gas limit per operation.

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
* **V1 is deprecated.** New accounts must use PQAccountV2 (see `docs/pqaccount-v2.md` and the `v2_2` record in
  `deployments/qms-testnet.json`). V1's `rotateKey` has no zero check, no retired-root check and no proof of
  possession (QMS-06), so a typo can brick the account and a used key can be re-armed. Do not deploy new V1 accounts
  and do not rotate a live V1 key; migrate funds to a V2 account instead. The V1 contracts on this branch are left
  unchanged for the existing testnet deployment.

### Live UserOperations

The first three were sent directly through `EntryPoint.handleOps`, with the deployer acting as the bundler. Each is signed with a fresh LMS leaf.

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

Reproduce (needs a funded testnet deployer key in the local environment file):

```bash
forge build && cd signer && node scripts/qms-live.ts
```

## Browser wallet (apps/extension)

PQ Wallet (PQ stands for Post-Quantum) is a Manifest V3 extension for Edge and Chrome that creates and controls PQAccountV2.1 accounts:
encrypted Argon2id vault, mandatory encrypted backup, LMS-signed UserOperations through a bundler, delayed key
rotation, and a per-account daily limit enforced on chain. See `apps/extension/README.md` for how to load it, the
security model, the post-quantum scope and residual risks.

* **Use the PQAccountV2.1 factory `0xE20D32B19767642988a5994EC2c72aC6C98d5D8a`.** The earlier V2 factory
  `0xC376032e9F2Daa9ad0813c6C3D8e2306744B5B3b` is **deprecated and vulnerable** (QMS-01: a key thief could burn leaves and
  take over through emergency rotation). Do not create accounts with it; move funds from any account it created.

## Bundler (Pimlico Alto)

[Pimlico Alto](https://github.com/pimlico/alto) 0.0.21 (open source, GPL-3.0) runs against the public QMS RPC with
EntryPoint v0.7.

* **Public online bundler (default for PQ Wallet):** `https://qms-pq-bundler.onrender.com` (configured via
  `render.yaml` and `bundler/public/`). Alto sits behind a zero-dependency Node proxy (`bundler/public/proxy.mjs`)
  with a `/health` check, a strict 7-method JSON-RPC allowlist, `/metrics` and debug routes blocked, a 64 KB body
  cap, batch requests rejected, and per-IP rate limiting (stricter on `eth_sendUserOperation`). It runs on Render's
  free tier and sleeps after 15 minutes of inactivity (~30–60 s cold start on the first request after idle).
* **Local development bundler:** Configuration is in `bundler/alto.config.json`.

* **Unsafe mode, stated plainly.** The public QMS RPC does not offer `debug_traceCall`, so Alto cannot run the
  ERC-7562 opcode and storage-access tracing that a safe shared-mempool bundler performs. It runs with
  `safe-mode: false`: operations are still fully simulated (`eth_call` with state overrides) and gas-checked, but the
  validation rules are not enforced by tracing. This is fine for a single-operator testnet bundler and is not a
  substitute for a tracing bundler on a public mempool. `PQAccount.validateUserOp` itself stays within ERC-7562 (it only
  reads the account's own storage and calls the SHA-256 precompile).
* **Executor key.** A separate, testnet-only executor key pays for bundle transactions and is refunded by the
  EntryPoint. It is read from the project's environment file at start and never logged. It was funded with 0.2 QMS.
* **Simulation contracts.** On first start Alto deployed its helper contracts through the deterministic deployer
  (`deploy-simulations-contract: true`), for about 0.0018 QMS. The EntryPoint v0.7 simulation contract is at
  [`0xF9eF0B23…9174`](https://testnet.qmsscan.io/address/0xF9eF0B236f3B3152eBB1E303b8665ffCE3109174) and the Pimlico
  simulation contract at [`0xB27a5572…cF62`](https://testnet.qmsscan.io/address/0xB27a55727307Fd15F356a6C21b1836DDed12cF62).
* **Per-operation gas ceiling: 7M.** Alto rejects any UserOp whose AA95 gas floor (all limits, scaled by the 105%
  executor multiplier) exceeds `max-gas-per-user-op`. A wallet's first UserOp deploys its PQAccountV2 through
  `initCode` (about 3.7M gas for the deployment, on top of validation and the call), which did not fit the old 3M
  ceiling. The ceiling is now 7M: it fits the wallet core's own 6M hard cap per UserOp with the multiplier's headroom,
  stays far below the 36M QMS block gas limit and the 16M bundle limit, and changes nothing for ordinary operations
  (about 0.3M). The fee is still bounded on chain: PQAccountV2 rejects any UserOp whose maximum cost exceeds its gas
  cost cap (0.01 QMS by default), and the wallet checks the same bound before signing. This keeps the extension
  free of any ECDSA key: no separate funded EOA is needed to deploy the account.
* **Network exposure.** Alto 0.0.21 always listens on all interfaces (port 4337). Keep that port closed to other
  machines with the host firewall; the demo service only talks to it over `127.0.0.1`.

### UserOperations through the bundler

Each was submitted with `eth_sendUserOperation` and confirmed with `eth_getUserOperationReceipt`. Verification gas
limit: 300,000. Call gas and pre-verification gas come from `eth_estimateUserOperationGas`, fees from
`pimlico_getUserOperationGasPrice`.

| # | Operation | Leaf | UserOp hash | Transaction | Receipt gas | UserOp `actualGasUsed` |
|---|---|---|---|---|---|---|
| 4 | No-op call (CLI) | 3 | `0xbc6fc9a5…d7fa` | [`0x90e0e108…`](https://testnet.qmsscan.io/tx/0x90e0e1089709ef800fe2b916001f54f805c98a7425b8eee6d2c0389f82548ecd) | 251,750 | 269,556 |
| 5 | Transfer 0.001 QMS (CLI) | 4 | `0x643019ca…a791` | [`0x3fd0a602…`](https://testnet.qmsscan.io/tx/0x3fd0a6027e2e5ad20ca11fa689f3df207600bc3a0d321074c6d4c9f504050953) | 264,970 | 281,860 |
| 6 | No-op call (demo UI, headless browser) | 5 | `0x750c9c48…915c` | [`0x3ed2f6f2…`](https://testnet.qmsscan.io/tx/0x3ed2f6f2ce858114c4fc97bf4bead1ec527032cbb0d0a9dc7d82911c9d392275) | 255,635 | 273,561 |
| 7 | No-op call (CLI) | 6 | `0x5b91c663…a14f` | [`0xaef220a4…`](https://testnet.qmsscan.io/tx/0xaef220a46508ab884543910759ad8153fcad142c3148869b37f4e56ad6eb3005) | 259,712 | 277,566 |
| 8 | No-op call (demo UI, headless browser) | 7 | `0xfc8e6ddd…2419` | [`0xdc81521f…`](https://testnet.qmsscan.io/tx/0xdc81521f0af96747ecf087ebca8251781bdf337459da0b07de43346df508de74) | 251,704 | 269,546 |

Full hashes are in `deployments/qms-testnet.json` under `bundlerOps`. `actualGasUsed` is the EntryPoint's own
accounting (full pre-verification gas plus its charge on unused call gas), so it sits slightly above the receipt gas.

Run it:

```powershell
# Windows (PowerShell). Needs the bundler executor key in the local environment file.
powershell -ExecutionPolicy Bypass -File scripts/bundler.ps1
```

```bash
# Linux / macOS / WSL
./scripts/bundler.sh
```

Then send from the command line:

```bash
cd signer
node scripts/send-userop.ts noop
node scripts/send-userop.ts transfer 0x<recipient> 0.001     # capped at 0.01 QMS per operation
```

## Demo app

A small Vite + React app (`web/`) served by a local signer service (`signer/service/server.ts`). It shows the account,
its balance and EntryPoint deposit, one-time signatures used out of 1,024, the gas benchmark (reference vs optimized
verifier, live QMS figures and the worst case against the 500k cap), and every past operation with its gas and an
explorer link. It can send a QMS transfer or a no-op: the browser only posts the request; the service reserves a leaf,
signs the `userOpHash` with LMS and submits it to the local bundler. The LMS key stays on disk on the host and is never
part of the browser bundle.

The service binds to `127.0.0.1:8790` only, accepts sends only from its own page (or the local dev server), limits request size and caps
transfers at 0.01 QMS.

```powershell
# Start the bundler first (see above), then:
powershell -ExecutionPolicy Bypass -File scripts/demo.ps1        # builds web/ and serves http://127.0.0.1:8790
```

For UI development, run the service and `cd web && npm run dev` (http://127.0.0.1:5173, proxied to the service).
`node web/scripts/screenshot.mjs --send` is the headless end-to-end check: it opens the app in an installed Edge or
Chrome, sends a no-op from the UI, waits for inclusion and saves screenshots to `docs/`.

![Demo after a send](docs/demo-after-send.png)

## Key-state safety and rotation

* **Append-only state log.** Every leaf reservation and every signed message is appended (and fsynced) to
  `state.log` next to the key before `state.json` is updated. The signer can also mirror the same log to a second
  location, such as another drive (see `signer/src/keystore.ts`).
* **Rollback detection.** If `state.json` is ever older than the log (for example after restoring an old backup), the
  keystore refuses to load instead of reusing leaves. `node src/cli.ts restore-state --dir <key>` rebuilds the state
  from the log's high-water mark.
* **Encrypted backup.** `node scripts/keystore-backup.ts backup` writes the key, its state and its log into one file
  encrypted with AES-256-GCM under a scrypt-derived key (N = 2^17). The passphrase is asked for at the terminal and is
  never stored; files go to `signer/backups/`, which is gitignored. Keep a copy somewhere other than this machine.
* **Chain-checked restore.** `node scripts/keystore-backup.ts restore --in <file> --dir <empty dir>` only restores into
  an empty directory. A backup is always older than the live key, so before installing it the script reads the
  EntryPoint nonce of every leaf, finds the last one used on chain and moves the counter past it plus a margin of 16
  (`--skip`) for operations that were signed but never included. A restored key therefore never signs a leaf twice.
  Tested on QMS Testnet 2 with a throwaway copy: the backup's counter was 7 and the restored key resumed at leaf 23.
* **Rotation.** `node scripts/rotate-key.ts` generates the next key (`<key>-e<epoch>`), simulates
  `rotateKey(I, root)` from the account and prints the plan without sending anything. `--execute` sends the rotation
  as an LMS-signed operation through the bundler (one leaf of the current key), checks the new root on chain and makes
  the new key active. The live key has **not** been rotated; the plan was simulated successfully on QMS Testnet 2
  (6/1,024 leaves used at the time), and the full rotation, including a first operation signed by the new key, was exercised on a
  local node.

## If the key is stolen (V2)

LMS gives the account one key. Anyone who copies it signs exactly like the owner, so V2 limits the damage and lets
the owner block a takeover, but cannot hand control back to the owner alone.

* **What a thief can do right away:** send native QMS up to the daily limit per 24 h window (to any address, or only
  to the allowlist if it is on), move ERC-20 tokens and NFTs without a limit, spend gas up to the per-op cap, burn
  one-time leaves, and propose a rotation to its own key.
* **What a thief cannot do:** raise the limit, turn the allowlist off, add addresses or swap the key without waiting
  `securityDelay` (48 h by default), and it cannot stop the owner from cancelling any of those. Leaves 1016 to 1023
  can only cancel, and the contract proves at least one of them is always free while a rotation is pending
  (`docs/pqaccount-v2.md`, Key rotation). Operations that would do nothing are rejected before they spend a leaf.
* **What the owner must do:** watch for `KeyRotationRecorded` and pending-change events it did not send, cancel
  each one within the delay, move tokens and NFTs out first, and propose a rotation to a fresh key. If the
  thief cancels it, try again (8 attempts per key). Fund the account or its EntryPoint deposit if the thief drained
  gas, or use a paymaster if the thief lowered the gas cap.
* **The honest limit:** a determined thief can also cancel every owner rotation and use up the 8 proposal leaves,
  leaving the account frozen on the shared key with QMS leaking at the daily limit. Treat a stolen key as "get the
  assets out", not "recover the account". Use `v2_2`; `v2_1` and `v2` are deprecated (QMS-01). The full list of
  residual risks is in `docs/pqaccount-v2.md`.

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
| `bundler/` | Pimlico Alto configuration for QMS Testnet 2 |
| `scripts/` | Start scripts for the bundler and the demo |
| `signer/src/aa.ts` | Bundler client: builds, signs and submits UserOperations, tracks history |
| `signer/scripts/send-userop.ts` | Send a no-op or a transfer through the bundler |
| `signer/scripts/rotate-key.ts` | Key rotation plan and execution |
| `signer/scripts/keystore-backup.ts` | Encrypted keystore backup and chain-checked restore |
| `signer/service/` | Local signer service behind the demo app |
| `web/` | Demo app (Vite + React) |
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

Every seed, key and passphrase committed under test fixtures or used by the test suites (Foundry, signer, wallet core,
extension) is **public test material**. The bench script funds itself from anvil's well-known test mnemonic (or
`BENCH_PRIVATE_KEY` for another local chain). None of these hold value; never reuse them on a live network.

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
* **Signer tests:** 20 passing (vectors, keystore state rules, state-log rollback detection and mirroring, encrypted
  backup round trip, wrong passphrase, tampering and counter-only-moves-forward on restore).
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

`forge test` runs with `ffi = true`: the Solidity tests call the TypeScript signer as a local process so the verifier is
checked against real signatures rather than hard-coded vectors. ffi lets test code run local commands, so only run
`forge test` on a checkout you trust.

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
  it on chain. Restoring an old `state.json` is caught by the append-only state log; losing both the state and every
  copy of the log is still unsafe, so keep the log mirrored.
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

Keys are read from a local environment file that is gitignored; the repository ships a template with the variable
names. Use fresh testnet-only keys.

## Next steps

1. Run a tracing bundler (safe mode) once a QMS RPC with `debug_traceCall` is available.
2. A two-level HSS key, to raise the operation limit beyond 1,024 without a rotation transaction.
3. A paymaster, so a fresh account does not need to hold QMS for gas.
4. Future fix, not planned for now: a hybrid second signature. LMS is stateful, and anyone who copies the key can sign exactly like the owner. Requiring a second signature, a passkey or an ECDSA co-signature, on top of LMS would stop a copied LMS key from being enough on its own. This is recorded as a possible future fix for that key-reuse risk; it is not implemented.

## PQAccountV2.3: rotation fee cap

V2.3 keeps everything from V2.2 and changes one rule: key-rotation operations get their own, higher fee cap.

- **Why.** The per-account gas-cost cap can be lowered instantly (raising it takes 48 h). Someone holding a stolen key could drop it to the 0.001 QMS floor, and in a fee spike the owner's cancel would then fail validation. In V2.3 that cancel still goes through.
- **Rule.** Propose, cancel and finalize ops (signed on the reserved leaves, or by the pending key) pass the cost check up to max(stored cap, ROTATION_GAS_COST_CAP_GWEI). The constant is 50,000,000 gwei (0.05 QMS). Everything else, including an execute() call that wraps key management, keeps the normal stored cap.
- **View.** rotationGasCostCapGwei() returns the effective rotation cap. VERSION and the factory's ACCOUNT_VERSION are "2.3".
- **Fee exposure bound (corrected).** The earlier figure of 16 rotation-cap ops and 0.8 QMS per epoch was too low. A finalize signed by the pending key can be included and then revert (a cancel in the same bundle defeats it), and the account still pays for it. With one finalize per proposal, one epoch can pay for at most 8 proposals + 8 cancels + 8 reverted finalizes = 24 rotation ops.
- **One finalize per proposal.** The pending key has 1024 leaves. Before this fix, a bundle of many finalize ops signed by the pending key, placed ahead of a cancel, had every finalize validated and then reverted in execution, and the account still paid for each one. That could cost far more than 0.8 QMS in one epoch. Now validation accepts only the first finalize of each proposal and rejects any later one, so a bundle with two or more is refused as a whole. Side effect: if a finalize is included but reverts while the proposal is still pending (for example it ran out of execution gas), that proposal cannot be finalized again. Cancel it and propose again.
- **Per-field gas ceilings for rotation ops.** Even with one finalize per proposal, a rotation op could declare far more gas than it uses. preVerificationGas is paid in full, so an inflated value pushed the paid cost of each op up to the 0.05 QMS cap, and 24 such ops cost about 0.92 QMS or more. Validation now rejects a propose, cancel or finalize whose verificationGasLimit is above 600,000, whose callGasLimit is above 200,000, or whose preVerificationGas is above 150,000 (ROTATION_MAX_VERIFICATION_GAS, ROTATION_MAX_CALL_GAS, ROTATION_MAX_PRE_VERIFICATION_GAS). This applies with or without a paymaster. Ordinary ops are not affected. The ceilings do not lower the 0.05 QMS rotation cap. The wallet's fixed limits fit with margin: cancel 320,000 / 60,000 / 60,000 and propose 400,000 / 100,000 / 70,000 (verification / call / preVerification). The EIP-7623 fit in wallet-core leaves both unchanged. A finalize uses bundler estimates, so the wallet must keep finalize verificationGasLimit at or below 600,000, callGasLimit at or below 200,000 and preVerificationGas at or below 150,000, or the account rejects it.
- **Hard ceiling on rotation fees per epoch.** Each rotation op pays at most the 0.05 QMS rotation cap. With at most 24 rotation ops per epoch, the account can lose at most 24 x 0.05 = 1.2 QMS of fees to rotation ops in one epoch. This is an upper bound, not a tight one. The worst case measured in test_worstCaseRotationDrainWithCeilings is 1.1096 QMS: 8 proposals, 8 cancels and 8 reverted finalizes, each with preVerificationGas 150,000 and limits chosen to maximize the amount paid. Rotation ops sponsored by a paymaster are paid by the paymaster, not the account.
- **8-proposal limit, kept on purpose.** Letting proposals spill onto cancel-only leaves would only add a few more tries. A thief with the key can burn through any finite budget, and an unguarded spill could use up the last cancel-only leaf the owner needs to cancel. A safe version would need new storage counters and extra checks in the most security-critical path, all for a small gain. The wallet handles the honest-owner case instead: it scans for free propose leaves and warns early, at leaf 900 and again at leaf 960.
- **Tests.** test/R5Adversarial.t.sol adds adversarial cases: all 1,296 sequences of a thief lowering the cap, proposing and spamming cancels, after which the owner's cancel at 113 gwei and propose at 87 gwei still land; the per-field ceilings; the worst-case drain; an execute() that wraps key management; and a hostile paymaster. test/R5RotationGasCap.t.sol has unit tests, a fuzz test and invariants: a lowered cap never blocks a spike cancel; both caps are hard upper bounds; normal ops stay under the normal cap; leaf reservation and fee exposure stay bounded.
- **Migration.** Deployed V2.2 accounts are immutable and keep the old behavior. Getting V2.3 means deploying the V2.3 factory and moving funds to a new account. The wallet supports both versions and falls back to the normal cap on V2.2.
