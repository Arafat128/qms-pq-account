# PQAccountV2

LMS-only ERC-4337 account (EntryPoint v0.7) for QMS Testnet 2 (chain 19480). It is V1 plus delayed key rotation,
a spending policy and hardening. Source version is 2.4 (per-token ERC-20 daily caps). The live factories on QMS
Testnet 2 are `v2_2` and `v2_4`. There is no ECDSA owner, no guardian, no social recovery, no
proxy and no initializer. Recovery is the encrypted off-chain backup of the LMS key.

| Account version | Status | Factory |
|---|---|---|
| v2.2 | Live | [0xc0e3F6e65979466694C74e10A09019a3279ded21](https://testnet.qmsscan.io/address/0xc0e3F6e65979466694C74e10A09019a3279ded21) |
| v2.4 | Live | [0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a](https://testnet.qmsscan.io/address/0x4DeEe645D7b3A2Ba2D04B621A1e4f3006f1C0E0a) |

| | Address |
|---|---|
| EntryPoint v0.7 | [0x0000000071727De22E5E9d8BAf0edAc6f37da032](https://testnet.qmsscan.io/address/0x0000000071727De22E5E9d8BAf0edAc6f37da032) |
| PQAccountV2 (test account, daily limit 0.05 QMS) | [0x0D54BCfD9f6e6871c88368A1ecA64aac93617D8E](https://testnet.qmsscan.io/address/0x0D54BCfD9f6e6871c88368A1ecA64aac93617D8E) |

Existing v2.2 accounts keep their addresses and history, and they keep working. New accounts use the live v2.4 factory. The guided move from v2.2 to v2.4 is available in the wallet. Every transfer needs the owner's post-quantum signature.

The live v2.2 factory and its test account are verified on the explorer. Full record: `deployments/qms-testnet.json` under `v2_2`; the account creation
code the factory embeds is pinned in `deployments/v2_2-pqaccount-creation-code.json`. The live v2.4 factory record is `deployments/v2_4-factory.json`, and its account creation code is pinned in `deployments/v2_4-pqaccount-creation-code.json`.

## Design

### Authorization

* Signature: unchanged 2,508-byte LMS-H10/W4 signature over the `userOpHash`. The EntryPoint's hash already
  commits to the chain id and the EntryPoint address, and the account only accepts `validateUserOp` from
  its immutable EntryPoint, so an operation cannot be replayed on another chain or through another EntryPoint.
* Nonce: `nonce = ((epoch << 32) | q) << 64`, sequence 0. The account rejects any other sequence and any nonce
  whose leaf does not match the signature's leaf, so each leaf authorizes at most one operation and the EntryPoint's
  nonce map is the on-chain record of used leaves. Leaves can be skipped.
* Malleability: the verifier accepts only the exact length and type codes, and every byte is bound by the hash
  chains or the Merkle path. A third party cannot turn a valid signature into another valid one; the key holder can
  produce several (randomizer C), which is harmless because the nonce, not the signature, prevents replay.
* `leavesUsed` counts leaves of the current key consumed on chain (incremented in validation, packed into
  the slot validation already reads).

### Key rotation (no bricking)

* **Delayed rotation.** The current key proposes with a UserOp whose callData is `proposeKeyRotation(I, root)`. The new key becomes active
  only through a UserOp signed by the new key itself, with nonce epoch = current + 1 and callData exactly
  `finalizeKeyRotation(root)`. Validation returns `validAfter = executeAfter`, so the EntryPoint refuses it
  before the delay ends, and `finalizeKeyRotation` checks the time again. This is proof of possession: a
  key nobody holds can never be activated.
* Until activation the current key keeps full control and can cancel at any time.
* There is no immediate rotation: every key change waits `securityDelay` and can be cancelled by the current key.
* **Key management happens in validation.** A UserOp whose whole callData is `proposeKeyRotation(I, root)` or
  `cancelKeyRotation()` validates only if it will take effect, and validation applies it. So an operation that
  would do nothing (a second proposal while one is pending, a cancel with nothing pending, a retired, current or zero
  key, dirty or extra calldata) fails validation and never spends a leaf. The propose UserOp's execution call starts
  the delay (`executeAfter = now + securityDelay`); if that call never runs, for example out of gas, the proposal is
  recorded with `executeAfter = 0`: it blocks new proposals, cannot be finalized and can be cancelled. Neither
  function can be reached through `execute` (EntryPoint only).
* **Leaf classes.** Every key has three classes:

  | Leaves | Accepts |
  |---|---|
  | 0 to 1007 | Any call except propose and finalize; cancel while pending. |
  | 1008 to 1015 (`PROPOSE_LEAVES` = 8) | `proposeKeyRotation` while nothing is pending, or `cancelKeyRotation` while a rotation is pending. |
  | 1016 to 1023 (`CANCEL_ONLY_LEAVES` = 8) | Only `cancelKeyRotation`, only while something is pending. |

* **Why a pending rotation can always be cancelled (QMS-01 R-01).** Within one key epoch a proposal exists only
  between a successful propose and the next successful cancel (or the finalize, which starts a new epoch with
  fresh leaves). So whenever a rotation is pending, cancels = proposals - 1 <= `PROPOSE_LEAVES` - 1 = 7, and at most
  7 of the 8 cancel-only leaves are spent. Whoever holds the current key, owner or thief, can therefore always cancel
  a pending rotation, however many leaves the other side burns. Because the effects are applied in validation,
  ordering inside a bundle cannot break this (validation runs op by op before any execution). The invariant
  `invariant_pendingRotationAlwaysCancellable` checks it against a model of leaf budgets (the fuzzer reaches the
  tight case of 7 spent), and a mutation with 9 propose and 7 cancel-only leaves breaks it.
* **Rate limit: not added.** Validation must not read `block.timestamp` (ERC-7562), so a per-day op cap would have
  to be a budget released from a stored activation time. An idle account then has its whole budget banked and a
  thief burns it at once, while an active owner gets throttled. With the leaf classes, burning normal leaves no
  longer gives a thief anything beyond what it already has (spending within the policy), so the cap would cost
  legitimate use without closing an attack.
* **Bundles: a cancel beats a finalize in the same bundle (recheck 2, N-01).** EntryPoint v0.7 validates every op in
  a bundle before any op executes. A finalize is validated while the proposal is still pending, but a cancel by the
  current key anywhere in the same bundle, even after the finalize, clears the proposal during its own validation.
  `finalizeKeyRotation` then reverts with `NoPendingRotation`: the finalize op is included with `success = false`
  and its leaf of the new key is spent. The effect is symmetric, so it also stops a thief's finalize. Other bundle
  orders behave consistently: propose then cancel leaves nothing pending (the propose execution reverts with
  `RotationNotRecorded`), cancel then propose records the new proposal, and two proposes or two cancels in one
  bundle make the second fail validation, which reverts the whole bundle without spending anything (resend the op
  alone). See `test_Q3a` to `test_Q3g` in `test/Recheck2Regression.t.sol`.
* Retired roots can never come back (`retiredRoot`), so a used one-time key is never reactivated.
* Delay: `securityDelay`, default 48 h, bounds 1 h to 30 days.

### Spending policy

* Daily limit on native QMS sent by `execute`, `executeBatch` and `withdrawDepositTo` to anything but
  the account itself. Window: UTC day (`block.timestamp / 1 days`). Batches are atomic.
* Per-token ERC-20 daily caps on `transfer`, `transferFrom`, `approve` and `increaseAllowance` decoded from
  calldata. The default cap is 0, so token outflow is refused until the owner raises that token's cap.
  Raising a token cap takes `securityDelay`; lowering is immediate. Allowlisted recipients and spenders bypass
  the matching cap. Native QMS and each token are charged independently.
* Allowlisted targets bypass the limit. Adding one takes `securityDelay`; removing is immediate.
* Raising the limit, raising a token cap, raising the gas cost cap and shortening the delay take `securityDelay`.
  Lowering any of them, or lengthening the delay, is immediate and drops a pending loosening of the same setting.
* Pending changes apply lazily: views and checks read the matured value as soon as its time comes, and storage
  catches up on the next change to that setting.
* **Fees.** `maxFeePerGas` must be non-zero for every operation, with or without a paymaster (QMS-01 R-02), so no
  operation is free; any real bundler prices above zero. Without a paymaster,
  `(verificationGasLimit + callGasLimit + preVerificationGas) * maxFeePerGas` must also be within
  `gasCostCapGwei` (default 0.01 QMS, floor 0.001 QMS). The cap stops a stolen key plus a hostile bundler from
  draining the account through fees, which the daily limit does not see.
* The EntryPoint is not a call target, so the deposit can only leave through `withdrawDepositTo`, which counts
  against the limit.

PQ Wallet v1.3.0 creates new accounts on the live PQAccountV2.4 factory. Existing PQAccountV2.2 accounts keep working and cap native QMS only, so the per-token ERC-20 caps above do not apply to their swaps. When approval is needed, a swap sends an exact approval and then a separate swap transaction. See [Using PQ Wallet v1.3.0](using-pq-wallet.md). Update to v1.2.1 or later before rotating keys.

### Validation and ERC-7562

Validation reads and writes only the account's own storage (`leavesUsed`, and the pending key for propose and
cancel), calls only the SHA-256 precompile and never reads `block.timestamp`: every time condition is returned as
`validAfter` for the EntryPoint to enforce, and the proposal's delay is started by the execution call.

## ABI for the wallet

Factory: `createAccount(bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt) returns (address)`,
`getAddress(bytes16,bytes32,uint128,uint256) view returns (address)`, `entryPoint()`. Event
`AccountCreated(address indexed account, bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt)`.

Account, sent as UserOp callData (EntryPoint) or, for the policy setters, through `execute(self, 0, data)`:

| Function | Notes |
|---|---|
| `execute(address dest, uint256 value, bytes data)` | EntryPoint only. dest must not be the EntryPoint. |
| `executeBatch(address[] dest, uint256[] value, bytes[] data)` | EntryPoint only, atomic. |
| `proposeKeyRotation(bytes16 I, bytes32 root)` | Only as the whole callData, leaves 1008-1015, nothing pending, usable key. Applied in validation; the call starts the delay. |
| `cancelKeyRotation()` | Only as the whole callData, any leaf, only while pending. Applied in validation; the call is a no-op. |
| `finalizeKeyRotation(bytes32 root)` | Only as the whole callData of a UserOp signed by the pending key, nonce epoch + 1. |
| `setDailyLimit(uint128)` / `cancelDailyLimitIncrease()` | |
| `setTokenDailyLimit(address,uint256)` / `cancelTokenDailyLimitIncrease(address)` | Per-token ERC-20 cap. Default 0. Raise delayed, lower immediate. |
| `setGasCostCap(uint48 gwei)` / `cancelGasCostCapIncrease()` | |
| `setSecurityDelay(uint32 seconds)` / `cancelSecurityDelayDecrease()` | |
| `setAllowlisted(address, bool)` | |
| `addDeposit(uint256)` / `withdrawDepositTo(address, uint256)` | |

Views: `nonceFor(uint64 epoch, uint256 q)`, `nonceForLeaf(uint256 q)`, `keyEpoch()`,
`lmsI()`, `lmsRoot()`, `leavesUsed()`, `retiredRoot(bytes32)`,
`pendingKeyRotation() -> (bytes16 I, bytes32 root, uint48 executeAfter)`, `dailyLimit()`,
`pendingDailyLimit() -> (uint128, uint48)`, `spentToday()`, `remainingToday()`,
`tokenDailyLimit(address)`, `pendingTokenDailyLimit(address) -> (uint256, uint48)`,
`tokenSpentToday(address)`, `tokenRemainingToday(address)`,
`gasCostCapGwei()`, `pendingGasCostCap() -> (uint48, uint48)`, `securityDelay()`,
`pendingSecurityDelay() -> (uint32, uint48)`, `isAllowlisted(address)`,
`allowlistStatus(address) -> (bool allowed, uint48 pendingAfter)`, `getDeposit()`, `getNonce()`,
`entryPoint()` and the constants `LEAVES`, `NORMAL_LEAVES`, `PROPOSE_LEAVES`, `CANCEL_ONLY_LEAVES_START`, `CANCEL_ONLY_LEAVES`,
`DEFAULT_SECURITY_DELAY`, `MIN_SECURITY_DELAY`, `MAX_SECURITY_DELAY`,
`DEFAULT_GAS_COST_CAP_GWEI`, `MIN_GAS_COST_CAP_GWEI`, `SPEND_PERIOD`.

Events: `AccountInitialized(IEntryPoint indexed, bytes16, bytes32, uint128)`,
`KeyRotationRecorded(uint64 indexed newEpoch, bytes16 I, bytes32 root)` (emitted in validation; treat any you did
not send as an alarm), `KeyRotationProposed(uint64 indexed newEpoch, bytes16 I, bytes32 root, uint48 executeAfter)`
(the delay started),
`KeyRotationCancelled(uint64 indexed newEpoch, bytes16 I, bytes32 root)`,
`KeyRotated(uint64 indexed epoch, bytes16 I, bytes32 root)`,
`DailyLimitChanged(uint128 old, uint128 new)`, `DailyLimitIncreaseProposed(uint128, uint48)`,
`DailyLimitIncreaseCancelled(uint128)`, `TokenDailyLimitChanged(address indexed, uint256, uint256)`,
`TokenDailyLimitIncreaseProposed(address indexed, uint256, uint48)`,
`TokenDailyLimitIncreaseCancelled(address indexed, uint256)`, `GasCostCapChanged(uint48, uint48)`,
`GasCostCapIncreaseProposed(uint48, uint48)`, `GasCostCapIncreaseCancelled(uint48)`,
`SecurityDelayChanged(uint32, uint32)`, `SecurityDelayDecreaseProposed(uint32, uint48)`,
`SecurityDelayDecreaseCancelled(uint32)`, `AllowlistAddProposed(address indexed, uint48)`,
`AllowlistRemoved(address indexed)`, `DepositWithdrawn(address indexed, uint256)`.
A lazily applied change has no event at the moment it matures; read `executeAfter` from its Proposed event.
Errors `KeyRetired` and `RotationAlreadyPending` are gone (those cases now fail validation); `RotationNotRecorded`
is new.

Wallet rules: sign normal operations only with leaves below 1008; propose only on 1008 to 1015 and cancel on
1016 to 1023; never send key management through `execute`; use a verification gas limit of 320,000 for normal ops
and cancels and 400,000 for proposals (validation also writes the pending key); after a proposal, check that
`pendingKeyRotation().executeAfter` is non-zero; watch for `KeyRotationRecorded` you did not send and cancel at once;
propose a rotation well before leaf 1008.

* **Send finalize alone (N-01).** Never bundle `finalizeKeyRotation` with other ops of the same account. After
  sending it, check the result: `keyEpoch()` must have increased and `lmsRoot()` must be the new root. If the
  finalize executed with `success = false` (look at `UserOperationEvent`), read `pendingKeyRotation()`: if nothing
  is pending, someone cancelled it, so the new key's leaf was spent and the owner must propose again.
* **Cancel under a low gas cap (N-02).** If the gas cost cap was lowered to its floor of 0.001 QMS, a cancel with
  the usual generous limits can be rejected. Build the cancel with tight gas limits, for example verification
  320,000, call 60,000 and preVerification 60,000 (440,000 in total; `validateUserOp` for a cancel costs about
  150,500 as measured by `test_Q5e`), and a fee no higher than needed: at 0.2 gwei that is 0.000088 QMS and passes. If even tight limits at the
  current fee exceed the cap, send the cancel through a paymaster, which skips the cap. If the cap is lowered and
  the fee spikes, the owner may have to wait for fees to fall or use a paymaster, but a thief cannot make the
  cancel impossible by the cap alone.

## Gas

| | V1 | V2 |
|---|---|---|
| `validateUserOp`, isolated, N=32, mean (min to max) | 139,683 (132,419 to 144,454) | 145,447 (138,183 to 150,218) |
| `validateUserOp` for a proposal (test signature) | | 218,491 (about 45k above a transfer's validation) |
| `validateUserOp` worst case | about 292k | about 298k |
| Transfer, whole transaction, steady state on QMS | 264,934 | 283,869 |

V2 adds about 5.6k to validation (one warm SSTORE for `leavesUsed` plus the selector and gas cap checks) and about
13k to a value transfer (spend window and allowlist reads and writes). Deployment (`v2_2`): factory 4,251,421 gas,
account 3,719,073 gas. The `v2_2` test account's first transfer through Alto used 307,785 gas.

## Tests

`forge test`: 44 unit tests (`test/PQAccountV2.t.sol`), 3 QMS-01 regression tests
(`test/EmergencyTakeoverRegression.t.sol`), 7 QMS-01 recheck regression tests (`test/Qms01RecheckRegression.t.sol`,
ported from Bug Hunter's PoC; test_2 and test_4 were exploits and now assert the attack fails), 10 fuzz tests
(`test/PQAccountV2.fuzz.t.sol`, 256 to 1,000 runs each), 5 invariants (`test/PQAccountV2.invariant.t.sol`, 256 runs x
depth 64, against an independent model that also tracks leaf budgets per class: spending never exceeds the limit in a
window, a rotation never takes effect early, only a valid signature from the active key (or the pending key's own
activation, valid from executeAfter) passes, key management validates exactly when the model says it takes effect,
a pending rotation is always cancellable, a proposal is possible while nothing is pending and propose leaves remain,
and neither an immediate rotation nor a zero-fee op is accepted).

Invariant probe limits (recheck 2, N-03): the invariant handler calls `validateUserOp` directly and models used
leaves with per-class counters, reusing one representative leaf per class (for example 1016 in the cancel probe).
The account itself does not reject a reused nonce, because the EntryPoint does, so the probes show that the account
logic accepts the cancel or proposal, not that the probed leaf's nonce is still unused. The property with real
EntryPoint nonces is covered by the ported recheck 2 tests: `test_Q4a` (cancels on a normal leaf, a propose leaf and
cancel-only leaves; 4 cancel-only leaves free), `test_Q4b` (worst case, every cancel on a cancel-only leaf; exactly 1
free, and the owner cancels on 1023) and `test_Q4c` (fresh reserve after a finalize).

Recheck 2 regression tests (`test/Recheck2Regression.t.sol`, 16 tests, ported from Bug Hunter's `Recheck2.t.sol`):
bundle ordering (Q3a to Q3g, including N-01 as documented behaviour), cancel-only reserve with real nonces (Q4a to
Q4c), gas cap floor, daily limit 0, drained balance and paymaster for cancels (Q5a to Q5e, including N-02 as
documented behaviour) and validation-time state writes (Q2). Gas comparison:
`forge test --match-contract ValidateGasV1V2 --isolate -vv`.

## Slither 0.11.6

No open findings on the V2 contracts (re-run after the QMS-01 R-01/R-02 fix: same by-design detectors, nothing
new). One was fixed (event emitted before the EntryPoint call in `withdrawDepositTo`); the rest are by design:

| Detector | Why it stays |
|---|---|
| arbitrary-send-eth (`_call`) | Sending to a signed destination is the account's job. Only EntryPoint-authenticated LMS operations reach it, under the daily limit. |
| incorrect-equality (7) | Comparisons against the zero sentinel of a pending timestamp or the current day index, not against balances. |
| calls-loop (`executeBatch`) | Intended; the batch is atomic and any failure reverts all of it. |
| costly-loop (spend window writes) | Warm writes in a batch cost 100 gas each after the first. |
| timestamp (20) | Delays are at least 1 hour; seconds of timestamp drift do not matter. Validation itself never reads the timestamp. |
| assembly, low-level-calls | Bubbling the callee's revert data. |
| naming-convention (`I`) | RFC 8554 notation. |
| too-many-digits | `creationCode` false positive. |

## Open risks

* Not audited. Testnet only until an external audit.
* Source account v2.4 charges ERC-20 `transfer` / `transferFrom` / `approve` / `increaseAllowance` against a
  per-token daily cap (default 0). The cap is skipped only for `transferFrom` and `approve`, and only when the
  target passes the full EIP-165 check: `supportsInterface(0x01ffc9a7)` is true, `supportsInterface(0xffffffff)`
  is false, and `supportsInterface(0x80ac58cd)` is true. Those two calls are then treated as NFT calls: the third
  word is a token id. `transfer` and `increaseAllowance` stay capped. `safeTransferFrom` and `setApprovalForAll`
  stay unlimited. The remaining accepted case is a full EIP-165 spoof on `approve` or `transferFrom` only; that
  is acceptable under the PQ-key threat model. Currently deployed v2_2 accounts on QMS Testnet 2 still enforce
  the native QMS limit only, until a new factory is deployed and users migrate.
* On v2.4, one included finalize is allowed per proposal. If that finalize fails, retries are refused until
  the owner cancels and proposes again. The wallet reads `finalizeTried()` and says so. Finalize also needs a
  leaf below 1008; if none is left, cancel and prepare a fresh key.
* The wallet keeps a registry of known factories. Existing v2.2 vaults and backups open by stored factory.
  New accounts use the newest factory that has a pinned address, which is v2.4. Existing v2.2 accounts keep working.
* The guided v2.2 to v2.4 move creates the new account first, then asks the owner to sign a small QMS seed
  to that address so the new account can pay for its own deploy. Tokens and remaining QMS move only after
  that, each with the owner's post-quantum signature. A failed step stays resumable from either account.
* The UTC-day window allows up to twice the limit across a day boundary.
* **A stolen key is shared control, not a takeover, but there is no exclusive recovery either.** The contract
  guarantees that a thief's key never activates as long as the owner sends a cancel within `securityDelay` of each
  proposal: a cancel-only leaf is always left for it. It cannot guarantee the owner gets the account back. Both sides
  hold the same key, so the thief can cancel every owner proposal, and by alternating propose and cancel it can spend
  all 8 propose leaves; after that nobody can rotate this key again. The account is then frozen on the shared key:
  either side can spend within the native daily limit and any configured token caps (no total bound over time), NFTs
  are not limited, and either side can burn the normal leaves. This is the limit of LMS-only control with no second
  key; a guardian or a second committed cancel key would be needed to do better.
* The owner must be watching. A thief's proposal finalizes after `securityDelay` (default 48 h) unless cancelled,
  so the wallet must alert on `KeyRotationRecorded` it did not send and cancel at once.
* The owner's cancel must be includable. Anyone can fund the account or its EntryPoint deposit, so a drained balance
  is not a blocker. A thief can lower `gasCostCapGwei` to 0.001 QMS at once. A cancel with generous default limits
  (for example 450k + 300k + 100k = 850k gas at 2 gwei = 0.0017 QMS) is then rejected; the owner must use tight
  limits (440k gas, which fits at 0.2 gwei) or a paymaster, which skips the cap (N-02, Wallet rules). If the fee
  rises above about 2.27 gwei, even tight limits exceed the floor cap and only a paymaster works.
* Fee drain by a key holder: every op may pay up to the gas cap to the bundler's beneficiary, so a thief bundling its
  own ops can move up to about 1,024 x 0.01 QMS per key through fees at the default cap.
* A cancel by the current key anywhere in a bundle defeats a finalize in the same bundle, even one placed before
  it, and spends the new key's finalize leaf (N-01). Wallets must send finalize alone and check the result.
* An owner gets 8 proposal attempts per key (cancels are not counted against them).
* If every leaf of the current key is spent while no usable rotation is pending, the account is stuck.
* There is no ERC-1271 signing on purpose: off-chain signatures would spend leaves outside the nonce map.
* The public QMS RPC has no `debug_traceCall`, so the bundler cannot enforce ERC-7562 by tracing.
