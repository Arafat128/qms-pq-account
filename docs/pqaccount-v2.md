# PQAccountV2

LMS-only ERC-4337 account (EntryPoint v0.7) for QMS Testnet 2 (chain 19480). It is V1 plus delayed key rotation,
a native spending policy and hardening. There is no ECDSA owner, no guardian, no social recovery, no proxy and no
initializer. Recovery is the encrypted off-chain backup of the LMS key.

| | Address |
|---|---|
| PQAccountV2Factory (QMS-01 fixed) | [0xE20D32B19767642988a5994EC2c72aC6C98d5D8a](https://testnet.qmsscan.io/address/0xE20D32B19767642988a5994EC2c72aC6C98d5D8a) |
| PQAccountV2 (test account, daily limit 0.05 QMS) | [0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a](https://testnet.qmsscan.io/address/0x1C218Cf2A1FE4C23a731A32f85F82bE431e7310a) |

Both are verified on the explorer. Full record: `deployments/qms-testnet.json` under `v2_1`. The previous factory at
`0xC376…5B3b` (`v2`) still exists on chain; new accounts must use `v2_1`.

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

* **Delayed rotation.** The current key calls `proposeKeyRotation(I, root)`. The new key becomes active
  only through a UserOp signed by the new key itself, with nonce epoch = current + 1 and callData exactly
  `finalizeKeyRotation(root)`. Validation returns `validAfter = executeAfter`, so the EntryPoint refuses it
  before the delay ends, and `finalizeKeyRotation` checks the time again. This is proof of possession: a
  key nobody holds can never be activated.
* Until activation the current key keeps full control and can `cancelKeyRotation()` at any time.
* **Reserved leaves.** Leaves 1008 to 1023 of every key can only call `proposeKeyRotation` and
  `cancelKeyRotation`. Normal operations must use leaves 0 to 1007. Even with every normal leaf spent, the
  key can still cancel a bad rotation and propose a new one. There is no immediate rotation: every key change
  waits `securityDelay` and can be cancelled by the current key.
* Retired roots can never come back (`retiredRoot`), so a used one-time key is never reactivated.
* Delay: `securityDelay`, default 48 h, bounds 1 h to 30 days.

### Spending policy

* Daily limit on native QMS sent by `execute`, `executeBatch` and `withdrawDepositTo` to anything but
  the account itself. Window: UTC day (`block.timestamp / 1 days`). Batches are atomic.
* Allowlisted targets bypass the limit. Adding one takes `securityDelay`; removing is immediate.
* Raising the limit, raising the gas cost cap and shortening the delay take `securityDelay`. Lowering any of
  them, or lengthening the delay, is immediate and drops a pending loosening of the same setting.
* Pending changes apply lazily: views and checks read the matured value as soon as its time comes, and storage
  catches up on the next change to that setting.
* **Gas cost cap.** Without a paymaster, `maxFeePerGas` must be non-zero and
  `(verificationGasLimit + callGasLimit + preVerificationGas) * maxFeePerGas` must be within
  `gasCostCapGwei` (default 0.01 QMS, floor 0.001 QMS). Zero fees used to let a key holder burn leaves for free;
  any real bundler prices above zero, so normal sends are unaffected. The cap stops a stolen key plus a hostile
  bundler from draining the account through fees, which the daily limit does not see.
* The EntryPoint is not a call target, so the deposit can only leave through `withdrawDepositTo`, which counts
  against the limit.

### Validation and ERC-7562

Validation reads only the account's own storage, calls only the SHA-256 precompile and never reads
`block.timestamp`: every time condition is returned as `validAfter` for the EntryPoint to enforce.

## ABI for the wallet

Factory: `createAccount(bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt) returns (address)`,
`getAddress(bytes16,bytes32,uint128,uint256) view returns (address)`, `entryPoint()`. Event
`AccountCreated(address indexed account, bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt)`.

Account, sent as UserOp callData (EntryPoint) or through `execute(self, 0, data)`:

| Function | Notes |
|---|---|
| `execute(address dest, uint256 value, bytes data)` | EntryPoint only. dest must not be the EntryPoint. |
| `executeBatch(address[] dest, uint256[] value, bytes[] data)` | EntryPoint only, atomic. |
| `proposeKeyRotation(bytes16 I, bytes32 root)` | Reserved leaves allowed. |
| `cancelKeyRotation()` | Reserved leaves allowed. |
| `finalizeKeyRotation(bytes32 root)` | Only as the whole callData of a UserOp signed by the pending key, nonce epoch + 1. |
| `setDailyLimit(uint128)` / `cancelDailyLimitIncrease()` | |
| `setGasCostCap(uint48 gwei)` / `cancelGasCostCapIncrease()` | |
| `setSecurityDelay(uint32 seconds)` / `cancelSecurityDelayDecrease()` | |
| `setAllowlisted(address, bool)` | |
| `addDeposit(uint256)` / `withdrawDepositTo(address, uint256)` | |

Views: `nonceFor(uint64 epoch, uint256 q)`, `nonceForLeaf(uint256 q)`, `keyEpoch()`,
`lmsI()`, `lmsRoot()`, `leavesUsed()`, `retiredRoot(bytes32)`,
`pendingKeyRotation() -> (bytes16 I, bytes32 root, uint48 executeAfter)`, `dailyLimit()`,
`pendingDailyLimit() -> (uint128, uint48)`, `spentToday()`, `remainingToday()`,
`gasCostCapGwei()`, `pendingGasCostCap() -> (uint48, uint48)`, `securityDelay()`,
`pendingSecurityDelay() -> (uint32, uint48)`, `isAllowlisted(address)`,
`allowlistStatus(address) -> (bool allowed, uint48 pendingAfter)`, `getDeposit()`, `getNonce()`,
`entryPoint()` and the constants `LEAVES`, `NORMAL_LEAVES`,
`DEFAULT_SECURITY_DELAY`, `MIN_SECURITY_DELAY`, `MAX_SECURITY_DELAY`,
`DEFAULT_GAS_COST_CAP_GWEI`, `MIN_GAS_COST_CAP_GWEI`, `SPEND_PERIOD`.

Events: `AccountInitialized(IEntryPoint indexed, bytes16, bytes32, uint128)`,
`KeyRotationProposed(uint64 indexed newEpoch, bytes16 I, bytes32 root, uint48 executeAfter)`,
`KeyRotationCancelled(uint64 indexed newEpoch, bytes16 I, bytes32 root)`,
`KeyRotated(uint64 indexed epoch, bytes16 I, bytes32 root)`,
`DailyLimitChanged(uint128 old, uint128 new)`, `DailyLimitIncreaseProposed(uint128, uint48)`,
`DailyLimitIncreaseCancelled(uint128)`, `GasCostCapChanged(uint48, uint48)`,
`GasCostCapIncreaseProposed(uint48, uint48)`, `GasCostCapIncreaseCancelled(uint48)`,
`SecurityDelayChanged(uint32, uint32)`, `SecurityDelayDecreaseProposed(uint32, uint48)`,
`SecurityDelayDecreaseCancelled(uint32)`, `AllowlistAddProposed(address indexed, uint48)`,
`AllowlistRemoved(address indexed)`, `DepositWithdrawn(address indexed, uint256)`.
A lazily applied change has no event at the moment it matures; read `executeAfter` from its Proposed event.

Wallet rules: sign normal operations only with leaves below 1008; keep the reserved leaves for key management;
use a verification gas limit of 320,000; propose a rotation well before leaf 1008.

## Gas

| | V1 | V2 |
|---|---|---|
| `validateUserOp`, isolated, N=32, mean (min to max) | 139,683 (132,419 to 144,454) | 145,284 (138,020 to 150,055) |
| `validateUserOp` worst case | about 292k | about 298k |
| Transfer, whole transaction, steady state on QMS | 264,934 | 283,869 |

V2 adds about 5.6k to validation (one warm SSTORE for `leavesUsed` plus the selector and gas cap checks) and about
13k to a value transfer (spend window and allowlist reads and writes). Deployment (`v2_1`): factory 4,149,361 gas,
account 3,623,637 gas.

## Tests

`forge test`: 41 unit tests (`test/PQAccountV2.t.sol`), 3 QMS-01 regression tests
(`test/EmergencyTakeoverRegression.t.sol`), 10 fuzz tests (`test/PQAccountV2.fuzz.t.sol`,
256 to 1,000 runs each), 4 invariants (`test/PQAccountV2.invariant.t.sol`, 256 runs x depth 64, against an
independent model: spending never exceeds the limit in a window, a rotation never takes effect early, only a valid
signature from the active key (or the pending key's own activation, valid from executeAfter) passes, the active
key can always authorize key management, and neither an immediate rotation nor a zero-fee op is accepted). Gas
comparison: `forge test --match-contract ValidateGasV1V2 --isolate -vv`.

## Slither 0.11.6

No open findings on the V2 contracts (re-run after the QMS-01 fix: same by-design detectors, nothing new). One was fixed (event emitted before the EntryPoint call in
`withdrawDepositTo`); the rest are by design:

| Detector | Why it stays |
|---|---|
| arbitrary-send-eth (`_call`) | Sending to a signed destination is the account's job. Only EntryPoint-authenticated LMS operations reach it, under the daily limit. |
| incorrect-equality (7) | Comparisons against the zero sentinel of a pending timestamp or the current day index, not against balances. |
| calls-loop (`executeBatch`) | Intended; the batch is atomic and any failure reverts all of it. |
| costly-loop (spend window writes) | Warm writes in a batch cost 100 gas each after the first. |
| timestamp (21) | Delays are at least 1 hour; seconds of timestamp drift do not matter. Validation itself never reads the timestamp. |
| assembly, low-level-calls | Bubbling the callee's revert data. |
| naming-convention (`I`) | RFC 8554 notation. |
| too-many-digits | `creationCode` false positive. |

## Open risks

* Not audited. Testnet only until an external audit.
* The daily limit covers native QMS only. ERC-20 and NFT transfers are not limited.
* A fixed UTC-day window allows up to twice the limit across a day boundary.
* Anyone holding the current key has full control within the policy. A key thief and the owner share that control:
  either can cancel the other's `proposeKeyRotation` and any pending loosening forever. The daily limit and gas
  cap bound the native-QMS loss rate while the race continues, but they do not bound the total if the thief keeps
  cancelling forever. The owner wins by cancelling within every delay window and finalizing a rotation to a key the
  thief does not have. Keep the key backup encrypted, offline and on one device at a time.
* If every leaf of the current key is spent (all 1,024, including the reserved ones) while no usable rotation is
  pending, the account is stuck. The reserved leaves make this need 16 wasted key-management operations. An attacker
  who keeps proposing and cancelling still spends reserved leaves; the owner should propose first and keep enough
  reserved leaves to cancel.
* There is no ERC-1271 signing on purpose: off-chain signatures would spend leaves outside the nonce map.
* The public QMS RPC has no `debug_traceCall`, so the bundler cannot enforce ERC-7562 by tracing.
