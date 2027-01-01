# @qms-pq/wallet-core

Browser-safe core of the QMS post-quantum wallet: an encrypted vault, LMS key management, crash-safe one-time-leaf
state, rotation planning, encrypted backup and ERC-4337 v0.7 UserOp signing for **PQAccountV2.2** (factory `0xc0e3F6e65979466694C74e10A09019a3279ded21`) on **QMS Testnet 2
(chain 19480) only**.

Runtime code uses only Web Crypto (`crypto.getRandomValues`, `crypto.subtle` AES-GCM), `@noble/hashes` (Argon2id,
HKDF, HMAC, SHA-256) and `viem` (ABI encoding, keccak). `tsconfig.json` type-checks `src/` with DOM types and no Node types,
so a Node-only API in the library fails the build.

The PQ Wallet v1.2.0 browser extension builds on this library to sign QWAP token swaps and other transactions with LMS keys. The swap interface and its session-only balance cache are part of the extension; see [Using PQ Wallet v1.2.0](../../docs/using-pq-wallet.md).

## API

```ts
import { WalletCore, chromeStorageAdapter } from "@qms-pq/wallet-core";

const core = new WalletCore({ storage: chromeStorageAdapter(chrome.storage.local), rpcUrl, bundlerUrl });
await core.createVault(pass);                 // refuses weak passphrases and never overwrites an existing vault
await core.unlock(pass); core.lock(); core.isLocked();
core.listAccounts();                          // [{ id, label, address, epoch, dailyLimitWei, pendingRotation, backupStale, createdAt }]
const a = await core.createAccount("Main", { dailyLimitWei }); // fresh LMS key; address = CREATE2(factory, key, limit), computed locally
core.deploymentCall(a.id);                    // { to: factory, data, address } for deploying from any EOA
core.getAddress(a.id);
await core.getLeafStatus(a.id);               // { used, total: 1024, warn, remaining, mustRotate, backupStale, state, ... }
await core.estimate({ accountId: a.id, to, valueWei, data });      // exact limits + fees the next send would use, maxCostWei, prefund: { ok, ... } (send's funds check)
await core.buildAndSend({ accountId: a.id, to, valueWei, data });  // waits for the receipt -> { userOpHash, txHash, leaf, status, ... }
const blob = await core.exportBackup(backupPass);
await core.importBackup(blob, backupPass);    // chain-checked leaf skip; creates a vault if none exists
await core.planRotation(a.id);                // { used, total, remaining, recommended, summary, phase, executeAfter, newRoot, ... }
await core.executeRotation(a.id);             // propose -> { phase: "proposed", txHash, executeAfter }; before then { phase: "waiting" };
                                              // after executeAfter the new key finalizes -> { phase: "finalized", txHash, newEpoch }
                                              // a finalize sent but not yet included -> { phase: "finalize-pending" }
await core.cancelRotation(a.id);              // cancel a pending rotation (e.g. one the wallet did not propose)
await core.getPendingRotation(a.id);         // read-only pending rotation: { pending, halfPending, isOurs, phase, ... }
await core.recoverLeafState(a.id);            // after LEAF_STATE: rebuild from the chain and stored ops; unproven propose slots are blocked
await core.getForeignLeafAlert(a.id);         // { flagged, unverified, ... }; acknowledgeForeignLeaves(a.id, leaves) clears both
core.setSelfBundler(eoaSelfBundler | null);   // attach after unlock (detached again by lock); EoaSelfBundler takes maxGasPriceWei
await core.executeRotation(a.id, { allowNewLeaf: true }); // likewise cancelRotation: consent to sign a new rotation op when a stored one is underpriced
```

`StorageAdapter` is `{ get(key), set(key, value), remove(key) }` over strings; each `set` must be atomic per key
(`chrome.storage.local` is). Errors are `CoreError` with a `code`: `BAD_PASSPHRASE` (wrong vault passphrase or modified vault), `BAD_BACKUP`
(wrong backup passphrase, tampered or not a backup), `LOCKED`, `KEYS_EXHAUSTED` (1008 normal leaves used; rotate),
plus `WEAK_PASSPHRASE`, `ROLLBACK_DETECTED` (nothing signed, retry), `BACKUP_REQUIRED`, `KEY_MISMATCH`, `GAS_CAP`, `DAILY_LIMIT`, `ZERO_FEE`
(the bundler quoted `maxFeePerGas` 0, which PQAccountV2.2 rejects; nothing signed), `CANCEL_GAS_CAPPED`
(a cancel with tight limits would still exceed the rotation gas cost cap; nothing signed), `ROTATION_GAS_CAPPED`
(the same for a propose or finalize),
`ROTATION_PENDING_FOREIGN`, `CHAIN`, `BUNDLER`,
`INVALID_INPUT`, `NOT_FOUND`. `buildAndSend` returns `status: "pending"` without `txHash` if no receipt arrives in 3 minutes. Unless submitting fails with a definite bundler rejection (`BundlerRejection`: an HTTP 200 JSON-RPC error with an ERC-4337 code, -32500..-32507 or -32602, or an AAxx reason), the signed op may already be with the bundler: timeouts, rate limits, network errors, gateway 5xx or HTML pages, -32603 and a different userOpHash all give `pending` with a `warning` that it may still land (or the receipt, if it appears), and the leaf stays used. A definite rejection is raised as an error.

**Pending sends.** The prefund and value of every signed send are written to the account's pending-send record before the op is sent, and are counted against its funds until the chain proves it can never land: the leaf's nonce is used on chain (by this op, or by another op, which is reported as foreign use and pauses ordinary sends), or the chain trusts a newer key epoch. A bundler receipt alone is not proof. There is no timer (Alto's mempool does not expire ops, and a signed op stays valid until its nonce is used). `reconcilePendingSends(id)` / `reconcileAllPendingSends()` run this check and report what was cleared and why; unlock starts it in the background (`lastPendingReconcile()`; option `reconcileOnUnlock`), and the extension can call it from a periodic alarm. The record is sealed under the vault key and stored through the `StorageAdapter` at `STORAGE_KEYS.app(pendingLedgerName(address))` = `qms-pq/app/_pending:<address, lower-case hex without 0x>`, so it survives a relaunch or an MV3 service-worker restart; app data names starting with `_` are reserved. `pendingSends(id)` lists them; `releasePendingSends(id, hashes?)` drops them on the owner's request only when the chain proves each targeted send can no longer land (its leaf nonce is used on chain, or the chain trusts a newer key epoch); otherwise nothing is released and it fails with `PENDING_MAY_LAND` ("This send could still go through. Wait, or resend it."). It never touches leaf records or stored ops, and it keeps a record that fails authentication (`CORRUPTED`).
Account labels are stored only inside the encrypted vault and backups.

Argon2id is the pure-JS `@noble/hashes` implementation (no WASM), so the extension CSP needs no `'wasm-unsafe-eval'`.

## Security design

**Vault.** A random 256-bit data key (DEK) is wrapped with AES-256-GCM under a key from Argon2id (64 MiB, t=3, p=1,
32-byte random salt; parameters below that are refused on create *and* on read, so a file cannot downgrade them).
Every write derives a fresh AES key with HKDF-SHA256 from the DEK and a new random 32-byte salt, and uses a new random
96-bit nonce. Format, version, KDF parameters, wrapped key, metadata (chain id, write counter, time) and the salts and
nonces are all authenticated as AES-GCM associated data, and the JSON shape is checked strictly before decrypting.
Seeds live in a binary section of the plaintext, so they never become JS strings. `lock()` zero-fills the DEK, the
leaf-MAC key, every seed and every cached Merkle tree in place. Passphrases are JS strings and cannot be wiped; the
caller should drop references quickly.

**Passphrase policy.** NFKC-normalized; at least 12 characters and an estimated 64 bits, with repeats, sequences and
common words discounted.

**One-time leaves (the critical part).** Per key, a LeafStore keeps two HMAC-SHA256-authenticated copies (MAC key
derived from the DEK) of `{ next, signed: leaf -> userOpHash }`. Sending runs under an exclusive lock (in-process,
plus Web Locks across extension contexts):

1. On the first use of a key in each unlock session, and whenever the state is missing, fails its MAC, or the copies
   disagree, all 1024 leaves are read from `EntryPoint.getNonce` and the counter jumps to
   `max(local, highest used + 1) + 16` when it was lost/unclear, or `highest used + 1 + 16` when the chain is ahead.
2. **Reserve**: `next = q + 1` is written to both copies and read back before q is used.
3. **Guard**: leaves q..q+31 must be unused on chain, otherwise the state was rolled back: skip ahead, sign nothing.
4. The UserOp hash is computed **locally** (v0.7 formula) and must equal `EntryPoint.getUserOpHash` from the RPC.
5. **Bind**: `signed[q] = userOpHash` is written durably; a different message for q is refused forever.
6. **Sign**: storage is re-read and must show q bound to exactly this hash; the signature is self-verified.

A crash at any point burns at most the reserved leaf. Re-signing the same (leaf, message) is harmless because
signing is deterministic. On chain, PQAccountV2 binds the leaf to the 2D nonce `((epoch << 32) | q) << 64` with sequence 0,
so the EntryPoint accepts each leaf once.

**Rotation (PQAccountV2, delayed).** From leaf 900 every send plans the next key (generated, persisted in the
vault, leaf state initialized) and returns a "Rotate soon" warning; from leaf 960 the warning says "ROTATE NOW" and
`getLeafStatus` / `planRotation` report `urgent: true`. Ordinary sends stop at leaf 1008. Proposing does not end
ordinary sends: the propose leaf is claimed by its binding and the ordinary counter stays where it is, so the wallet keeps
working during the 48 h delay.

PQAccountV2.2 leaf classes (the contract enforces them):

| Leaves | Accepts |
|---|---|
| 0-1007 | ordinary ops, and `cancelKeyRotation` while a rotation is pending |
| 1008-1015 (propose leaves) | `proposeKeyRotation` while nothing is pending, or `cancelKeyRotation` while a rotation is pending |
| 1016-1023 (cancel-only leaves) | only `cancelKeyRotation`, only while a rotation is pending |

Propose and cancel are whole-callData UserOps and take effect during validation, so one that would do nothing
fails validation and spends no leaf. A propose uses the next unused propose leaf (1008 or later). A cancel uses the
next leaf wherever the counter is: a normal leaf while normal leaves remain, otherwise a propose leaf. It never
skips ahead to the cancel-only leaves. Once the counter has reached 1016, a cancel uses a cancel-only leaf that is
unused on chain and not signed by this wallet: the next one at or above the counter, otherwise a random one below it
(a resync or restore can jump the counter past a leaf a thief left free). Because at most 7 cancels can happen while a
rotation is pending, at least one cancel-only leaf is always left on chain.

Every signed propose, cancel and finalize is stored. Before signing a new one, the wallet resends its stored op of the
same kind, unchanged, while that op's leaf is still unused on chain. A cancel that lost a race (a thief cancelled and
proposed again first) or whose submit was uncertain is therefore resent rather than replaced, and costs no further
leaf; each such round costs the thief a proposal leaf. A new cancel is signed only when the stored one cannot be
accepted any more (for example it pays less than the current gas price). The owner can cancel as long as the bundler
accepts the cancel and the wallet keeps its stored state; see the residual risks below.
When local leaf state is resynced or restored, the counter is capped at the first unused cancel-only leaf above
every used leaf.
If a proposal was recorded but its execution did not start the delay, it is half-pending (`executeAfter` 0):
it cannot be finalized, and cancel + propose again recovers. `getPendingRotation(id)` reads the on-chain pending
rotation without writing, and flags a proposal to a key this wallet does not hold (`foreign-pending`, `foreign-half-pending`).
`getLeafUsage(id)` compares the leaves used on chain with the leaves this wallet bound and returns `foreign`: leaves
someone else signed. A resync moving the counter past them does not make them this wallet's own.
`executeRotation` refuses while the newest backup predates the new key (an older backup cannot control the account
afterwards). There is no emergency rotation: PQAccountV2.1 removed `rotateKeyEmergency` (QMS-01), so every key
change waits the security delay; passing the old `{ emergency }` option fails with `INVALID_INPUT`. Step 1: the current key signs `proposeKeyRotation(I, root)`. Step 2, once `executeAfter` (48 h by default)
has passed by chain time: the **new** key signs `finalizeKeyRotation(root)` at nonce epoch + 1, leaf 0. The finalize is always sent alone, never bundled with other ops, because a cancel by the
current key anywhere in the same bundle makes it revert and spends a leaf of the new key. After inclusion the core
checks `keyEpoch()`, `lmsRoot()` and `pendingKeyRotation()`; if the new key is not active it returns
`phase: "finalize-failed"` with `newKeyLeafUsed: true` and a `message`.
**Fee caps.** Ordinary sends are held to the lower of `maxGasCostWei` (default 0.01 QMS) and the account's
`gasCostCapGwei`. Propose, cancel and finalize are rotation-safety ops and have their own cap, so a fee spike never
blocks an emergency cancel: the lower of `maxRotationGasCostWei` (default 0.05 QMS) and what the account accepts for
them. PQAccountV2.3 accepts them up to `rotationGasCostCapGwei()` = max(gasCostCap, 0.05 QMS) even when the normal cap was
lowered to its 0.001 QMS floor (a cancel, 440k gas, fits up to about 113 gwei; a propose, 570k, up to about 87 gwei).
On a PQAccountV2.2 account the contract applies its normal cap to them too, so there the wallet can not go above it.
`getGasCaps(id)` shows both caps and the highest fee at which a cancel or propose fits. Cancels and proposals use fixed
gas limits (cancel: verification 320k, call 60k, preVerification 60k; propose: 400k, 100k, 70k); if they exceed the
rotation cap, `cancelRotation` fails with `CANCEL_GAS_CAPPED` (propose or finalize: `ROTATION_GAS_CAPPED`) and signs
nothing. The prefund check still runs for every one of them. A pending
rotation the wallet did not propose is reported (`foreign-pending`) and can be cancelled with the current key. The new key is
promoted only once the chain shows its root and epoch. A rotation that lands while the
wallet is closed is adopted on the next use. A chain key that matches none of the wallet's keys stops all signing.

**Backup** (the only recovery method; no guardians). Same envelope with its own format tag, fresh DEK, salt and nonce,
containing every live key plus leaf counters, leaf bindings (the signed-leaf journal) and, from backup format 2, every
stored rotation op (signed, or write-ahead). Format 1 backups restore as before (no stored ops); a backup from a newer
format is refused. Stored ops are merged per leaf and kept only where the merged journal binds their hash. Import reads the chain first and fails closed if it
cannot. Every key that can still sign, the active key and a pending rotation key alike, moves to
max(backup counter, local counter, highest leaf used on chain + 1) + 16 + a random skip in [0, 128), and the backup's
leaf bindings are merged in (a leaf bound to two messages is never signable). Only a key with no history anywhere
starts at 0. The random skip gives two devices restored from one backup different starting leaves. Accounts whose
on-chain key is not in the backup are skipped.

**Other checks.** Testnet-only chain id (19480, also checked against `eth_chainId`); the account address is computed
from embedded PQAccount creation code whose hash is pinned and which reproduces the live account address in tests;
verification gas is 320k for deployed accounts; the max cost is capped at min(0.01 QMS, the account's on-chain
`gasCostCapGwei`) with the contract's formula; a bundler quote of `maxFeePerGas` 0 is refused (`ZERO_FEE`) because the account
rejects zero-fee UserOps without a paymaster; and native transfers are pre-checked against `remainingToday` so an op
that would revert on the daily limit is never signed. `buildAndSend` cannot call into the account itself or the EntryPoint.

## Residual risks

- **Storage rollback while a signed UserOp is still unconfirmed.** If storage is restored to a snapshot taken before a
  UserOp that the bundler accepted but has not included (or dropped), neither local state nor the chain knows that
  leaf, and it could be signed again. The send path waits for the receipt (up to 3 minutes) before releasing the
  account, which keeps this window small. It cannot be closed without a rollback-proof monotonic counter.
- **Two devices with the same key.** Within one install, every leaf-record update runs under one exclusive lock (Web
  Locks across the service worker, popup and pages) and every rotation op is stored write-ahead before it is signed, so
  a crash never leads to a second signature on a leaf (LMS signing is deterministic, so a re-sign of a bound leaf is
  byte-identical). Across installs (two devices restored from one backup, or the old device kept in use), any on-chain
  leaf use that this install's journal does not explain is flagged and ordinary sends stop (`FOREIGN_SIGNER`) until the
  owner acknowledges it (`acknowledgeForeignLeaves`) or rotates; rotation and cancel stay available. What remains: two
  installs that both sign before either op lands cannot see each other (nothing is on chain yet), so the first
  concurrent pair can still collide. Cancel-only leaves are walked in a per-install order, which makes a collision there
  unlikely, and it can only ever carry a cancel. Only one device may sign at a time.
- **Stored rotation ops** are in the backup only from the time it was made. A cancel signed after the last backup is
  lost with local storage, and the next cancel uses another leaf. A bundler that censors cancels can still block them.
- **B-08 (fixed in R5): proposing no longer depends on the leaf counter.** A proposal uses any propose leaf
  (1008-1015) that is unused on chain and not bound to a message by this wallet, found by its own chain scan, like
  cancel-only leaves (D-01). Once the ordinary leaves are gone, cancels take cancel-only leaves, never propose leaves,
  so cancels never eat into the 8 proposals. Used propose or cancel leaves (ours, a sibling's or a thief's) no longer
  push the ordinary counter on a resync. Trade-off: a propose leaf skipped by a restore could, in theory, have been
  signed by another device under a lost binding; the contract accepts only a propose or a cancel on it, so the worst case
  is a proposal the owner cancels (the watch alerts on it), never a transfer. The remaining hard limit is on chain:
  after 8 landed proposals in one key epoch (for example a thief proposing again and again), that key can not propose
  any more and funds must be moved to a new account with the ordinary leaves left; `KEYS_EXHAUSTED` says so. A backup
  restore or resync moves the ordinary counter only past used ordinary leaves (0-1007); used or bound propose and
  cancel-only leaves are tracked by their bindings and the chain scan, so they never end ordinary sends early.
- **R5 review hardening.** Missing or unauthenticated leaf records fail closed (`LEAF_STATE`) until
  `recoverLeafState` rebuilds them from the chain scan and the stored rotation and unsettled ops (every stored op binds
  its leaf; two hashes for one leaf block it). Export refuses damaged records. A receipt or a self-bundle counts only
  when the chain shows the leaf used and our userOpHash's event; a bundler rejection drops a held charge only when
  `simulateHandleOps` also refuses the op for a non-fee reason. A used leaf that cannot be attributed (logs unreadable)
  pauses ordinary sends with `LEAF_UNVERIFIED` until a re-check shows it ours or the owner acknowledges it; foreign use
  found by `getLeafUsage` is flagged at once. A higher bundler quote never signs a new rotation op on its own
  (`FEE_CHANGED` unless `allowNewLeaf`). Backups and the vault are format v2 (with unsettled ops, the pending ledger and
  peer install ids), so pre-R5 builds refuse to open them. The next rotation key is deliberately not derived from the
  current seed (a thief with the current key would also get the next one); a restored device instead avoids each
  peer install's first proposal and cancel slot. Two devices restored from the same backup that both propose before
  either lands still collide with a small probability. R4-09 residual: two devices restored from the exact same backup do not know each other's fresh install id, so when both cancel on cancel-only slots (1016-1023) before either cancel lands, they pick the same slot with probability about 1/8 (the 8 slots are walked in each install's own order, avoiding only the source install's first choice). This cannot be removed without coordination between the devices, and its impact is limited to cancels: those slots accept nothing but cancelKeyRotation. The owner should use one device at a time.
- **V2.3 rotation gas ceilings.** `ROTATION_MAX_VERIFICATION_GAS` 600,000, `ROTATION_MAX_CALL_GAS` 200,000 and
  `ROTATION_MAX_PREVERIFICATION_GAS` 150,000 are enforced on chain for cancel, propose and finalize. Propose and cancel
  use fixed limits well under them. A finalize takes the bundler's estimate (with margins) and clamps each field to its
  ceiling; if an estimate itself is above a ceiling, or the EIP-7623 floor fit would push verification above 600,000,
  it is refused with `GAS_LIMIT` before signing. A proposal for an undeployed account (which would bundle the ~4.5M
  deployment verification gas) is refused with `INVALID_INPUT`: deploy the account first.
- **Unmined-signature gap.** Every recovery (backup restore or merge, `recoverLeafState`, rollback detection) moves the
  ordinary counter to at least `RECOVERY_LEAF_GAP` (32) past the highest ordinary leaf with evidence of use (chain,
  stored ops, backup bindings), and blocks every propose slot (1008-1015) that no surviving record binds, because a
  forged proposal is the dangerous reuse. Cancel-only slots (1016-1023) stay usable: PQAccountV2.2 and V2.3 accept
  nothing but `cancelKeyRotation` on them, so a reuse there can at worst cancel a pending rotation, and the owner must
  always be able to cancel a thief's proposal. Cancels prefer unbound slots in the per-install order, avoid peers'
  first choices, and never reuse a slot bound by a stored op. The results report how many leaves were skipped
  (`skippedLeaves`) and which propose slots were blocked (`blockedCancelLeaves` is always empty). Cost: a restore can
  leave a key unable to propose from that device; funds can still be moved with ordinary sends. More than 32 unmined
  ordinary ops signed after the last backup would not be covered.
- **RPC cross-check.** With `rpcFallbackUrls`, the scans behind sync, recovery, restore and rotation slot picks read
  every endpoint. Any disagreement (logs missing on one side, heads differing, an endpoint unreachable) pauses ordinary
  sends with `LEAF_UNVERIFIED` until the RPCs agree or the owner acknowledges. Without a fallback RPC a dropped-log
  reply is only caught when a used leaf has no matching event.
- **Concurrency needs Web Locks** (or a single context). Every write is read back, but storage has no compare-and-set.
- **JS memory**: wiping is best effort (no control over GC copies, JIT or swap). The passphrase string stays in memory
  until it is garbage collected.
- **The RPC is trusted** for chain reads. It cannot choose what gets signed (the hash is computed locally), and its answers
  only move the leaf counter forward. A lying RPC could still hide used leaves during a restore.
- **Deployment** costs about 5.1M verification gas on PQAccountV2.2. The per-UserOp gas check mirrors the local Alto bundler's 7M `max-gas-per-user-op`, which applies to the bundle transaction gas limit (AA95 floor x 105%), not to the sum of the UserOp gas limits; a first send with initCode fits with its full margins. If only the margins would push an op over that limit, they are reduced (never below the estimate); `GAS_LIMIT` is raised only when the unmargined estimate itself does not fit. EIP-7623 is active on QMS Testnet 2 (verified read-only on 2026-12-17: `eth_estimateGas` returns 21000 + 40 per
non-zero and 10 per zero calldata byte, `eth_call` below that floor fails with "intrinsic gas too low", and headers carry
the Prague field `requestsHash`; see `docs/eip7623-testnet2.md`), and the wallet's math is also safe without it: the gas bound is never below the bundle transaction's EIP-7623 calldata floor (21000 + 10 x tokens), and the lowest bundle gas limit Alto can set for the op (zero calldata bytes at 4 gas, signature, nonce and beneficiary bytes at 4) must cover it: when it does not, `verificationGasLimit` is raised until it does (EntryPoint v0.7 charges no penalty on unused verification gas), and `GAS_LIMIT` is raised only when the result is above `max-gas-per-user-op`. Both bundler settings can be overridden with the `bundlerGasLimits` option ({ maxGasPerOp, executorGasMultiplier }, default 7M and 105). `GAS_CAP` means something else: the maximum fee (gas limits x `maxFeePerGas`) is above the account's fee cap. Before signing, the account's balance must cover any value sent plus whatever part of the prefund (all gas limits x `maxFeePerGas`) its EntryPoint deposit does not cover; the deposit never pays value. `ChainReader.accountFunds` returns `{ balance, deposit }`. The check runs for every UserOp, cancels included; a chain reader without `accountFunds` makes every send fail with `PREFUND_UNAVAILABLE` before signing.
  As a fallback, `deploymentCall` returns the permissionless factory call for any EOA (the address commits to the key
  and daily limit, so this cannot be front-run into a different account).
- `executeRotation` in the `waiting` phase sends nothing and has no `txHash`.
- The bundler runs in unsafe mode (see the repo README). The code has not been externally audited. Testnet only.

## Develop

```bash
npm install
npm run typecheck && npx tsc -p tsconfig.test.json
npm test                     # vitest: vault, leaf state, crash/rollback, backup, rotation, UserOp, LMS vectors
npm run live                 # optional live check on QMS Testnet 2 (needs a funded testnet deployer; see scripts/live-check.ts)
```
