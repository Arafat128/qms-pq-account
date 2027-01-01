// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {BaseAccount} from "account-abstraction/core/BaseAccount.sol";
import {SIG_VALIDATION_FAILED, SIG_VALIDATION_SUCCESS, _packValidationData} from "account-abstraction/core/Helpers.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC1155Receiver} from "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import {LMSVerifier} from "./LMSVerifier.sol";

/// @title PQAccountV2
/// @notice ERC-4337 (EntryPoint v0.7) account controlled only by LMS-H10/W4 keys. There is no ECDSA owner, no
///         guardian and no upgrade path. Recovery is by encrypted off-chain backup of the LMS key.
/// @dev Nonce layout (unchanged from V1): nonce = ((epoch << 32) | q) << 64, sequence 0. The EntryPoint accepts each
///      (epoch, q) once, so every LMS leaf authorizes at most one operation.
///
///      Key rotation is delayed: the current key proposes a new key, which can only become active through a UserOp
///      signed by the new key itself (nonce epoch = current + 1, callData = finalizeKeyRotation(root)). That UserOp
///      is returned with validAfter = executeAfter, so the EntryPoint refuses it before the delay ends, and the
///      finalize call re-checks the time. Until then the current key keeps full control and can cancel.
///      There is no immediate rotation: every key change waits securityDelay and can be cancelled.
///
///      Key management takes effect in validation, so a leaf is spent on it only if it actually happens (QMS-01 R-01).
///      A proposeKeyRotation UserOp is valid only on a propose leaf (NORMAL_LEAVES..CANCEL_ONLY_LEAVES_START - 1),
///      only while nothing is pending and only for a usable key; validation records the proposal and the execution
///      call that follows starts its delay. A cancelKeyRotation UserOp is valid on any leaf but only while a rotation
///      is pending, and validation clears it. Leaves CANCEL_ONLY_LEAVES_START..1023 accept nothing but that cancel.
///      Every successful cancel needs an earlier successful propose in the same epoch, so while a rotation is
///      pending at most PROPOSE_LEAVES - 1 cancels have happened and, because CANCEL_ONLY_LEAVES >= PROPOSE_LEAVES,
///      at least one cancel-only leaf is unused. Whoever holds the current key can always cancel a pending rotation.
///
///      Rotation-safety ops (propose, cancel and the pending key's finalize) may cost up to rotationGasCostCapGwei() =
///      max(gasCostCap, ROTATION_GAS_COST_CAP_GWEI), so lowering the normal cap (immediate, so a thief holding the key
///      can do it) never blocks the owner's cancel in a fee spike (V2.3). Their number is bounded by the leaf classes:
///      per key epoch at most PROPOSE_LEAVES proposals and as many cancels before the delay can end.
///
///      Loosening changes (raise the daily limit, raise a per-token ERC-20 daily cap, raise the gas cost cap, add to
///      the allowlist, shorten the delay) take effect securityDelay after they are proposed. Tightening changes take
///      effect at once and drop any pending loosening of the same setting. Pending changes are applied lazily: views
///      and checks read the matured value; storage is updated by the next change to that setting.
///
///      Native QMS outflow is charged against dailyLimit. ERC-20 transfer, transferFrom, approve and increaseAllowance
///      calldata is decoded and charged against a per-token daily cap (default 0, so token outflow is refused until
///      the owner raises that token's cap). Allowlisted recipients and spenders bypass the matching cap.
///      ERC-721 transferFrom and approve share those selectors. The cap is skipped only for those two selectors, and
///      only when the target passes the full EIP-165 check (0x01ffc9a7 true, 0xffffffff false, 0x80ac58cd true).
///      transfer and increaseAllowance stay capped. The remaining accepted case is a full EIP-165 spoof on
///      approve or transferFrom only; that is acceptable under the PQ-key threat model (C-13). ERC-1155 methods use
///      different selectors and were never charged.
contract PQAccountV2 is BaseAccount, IERC165, IERC721Receiver, IERC1155Receiver {
    uint256 public constant LEAVES = 1024;
    uint256 public constant NORMAL_LEAVES = 1008;
    uint256 public constant PROPOSE_LEAVES = 8;
    uint256 public constant CANCEL_ONLY_LEAVES_START = NORMAL_LEAVES + PROPOSE_LEAVES; // 1016
    uint256 public constant CANCEL_ONLY_LEAVES = LEAVES - CANCEL_ONLY_LEAVES_START; // 8, must be >= PROPOSE_LEAVES
    uint32 public constant DEFAULT_SECURITY_DELAY = 48 hours;
    uint32 public constant MIN_SECURITY_DELAY = 1 hours;
    uint32 public constant MAX_SECURITY_DELAY = 30 days;
    uint48 public constant DEFAULT_GAS_COST_CAP_GWEI = 10_000_000; // 0.01 QMS per UserOp
    uint48 public constant MIN_GAS_COST_CAP_GWEI = 1_000_000; // 0.001 QMS per UserOp
    /// @notice Floor of the cap for propose, cancel and finalize, whatever the normal cap: 0.05 QMS per UserOp.
    uint48 public constant ROTATION_GAS_COST_CAP_GWEI = 50_000_000;
    /// @notice Floor of the cap for a UserOp that deploys this account (initCode present): 0.05 QMS.
    ///         A v2.4 deploy is about 6.2M gas, so the 0.01 QMS default would refuse it above about 1.6 gwei.
    ///         0.05 QMS covers that deploy up to about 8 gwei. Current QMS Testnet 2 fees are well below 1 gwei.
    uint48 public constant DEPLOY_GAS_COST_CAP_GWEI = 50_000_000;
    string public constant VERSION = "2.4";
    /// @notice Per-field gas ceilings for propose, cancel and finalize UserOps. The wallet sends fixed limits
    ///         (cancel 320k/60k/60k, propose 400k/100k/70k; verification, call, preVerification), so these leave margin.
    uint256 public constant ROTATION_MAX_VERIFICATION_GAS = 600_000;
    uint256 public constant ROTATION_MAX_CALL_GAS = 200_000;
    uint256 public constant ROTATION_MAX_PRE_VERIFICATION_GAS = 150_000;
    uint256 public constant SPEND_PERIOD = 1 days;

    IEntryPoint private immutable _entryPoint;

    // slot 0: everything validateUserOp reads besides the root
    bytes16 public lmsI;
    uint64 public keyEpoch;
    uint16 public leavesUsed;
    uint48 internal _gasCostCapGwei;
    // slot 1
    bytes32 public lmsRoot;
    // slots 2-3
    bytes16 internal _pendingI;
    uint48 internal _pendingKeyAfter;
    // set in validation by the first finalize of the pending proposal; cleared with the proposal
    bool internal _finalizeTried;
    bytes32 internal _pendingRoot;
    // slot 4
    uint128 internal _dailyLimit;
    uint128 internal _spentInPeriod;
    // slot 5
    uint48 internal _spendPeriod;
    uint32 internal _securityDelay;
    uint32 internal _pendingDelay;
    uint48 internal _pendingDelayAfter;
    uint48 internal _pendingGasCapGwei;
    uint48 internal _pendingGasCapAfter;
    // slot 6
    uint128 internal _pendingLimit;
    uint48 internal _pendingLimitAfter;

    struct AllowEntry {
        bool allowed;
        uint48 pendingAfter;
    }

    mapping(address => AllowEntry) internal _allow;
    mapping(bytes32 => bool) public retiredRoot;

    struct TokenLimit {
        uint256 limit;
        uint256 pendingLimit;
        uint48 pendingAfter;
        uint256 spent;
        uint48 period;
    }

    mapping(address => TokenLimit) internal _tokenLimit;

    bytes4 private constant ERC20_TRANSFER = 0xa9059cbb;
    bytes4 private constant ERC20_TRANSFER_FROM = 0x23b872dd;
    bytes4 private constant ERC20_APPROVE = 0x095ea7b3;
    bytes4 private constant ERC20_INCREASE_ALLOWANCE = 0x39509351;
    /// @dev ERC-165 interface ids used to detect ERC-721 targets on colliding selectors (transferFrom / approve).
    bytes4 private constant ERC165_INTERFACE_ID = 0x01ffc9a7;
    bytes4 private constant ERC165_INVALID_ID = 0xffffffff;
    bytes4 private constant ERC721_INTERFACE_ID = 0x80ac58cd;

    event AccountInitialized(IEntryPoint indexed entryPoint, bytes16 I, bytes32 root, uint128 dailyLimit);
    event KeyRotationRecorded(uint64 indexed newEpoch, bytes16 I, bytes32 root);
    event KeyRotationProposed(uint64 indexed newEpoch, bytes16 I, bytes32 root, uint48 executeAfter);
    event KeyRotationCancelled(uint64 indexed newEpoch, bytes16 I, bytes32 root);
    event KeyRotated(uint64 indexed epoch, bytes16 I, bytes32 root);
    event DailyLimitChanged(uint128 oldLimit, uint128 newLimit);
    event DailyLimitIncreaseProposed(uint128 newLimit, uint48 executeAfter);
    event DailyLimitIncreaseCancelled(uint128 newLimit);
    event GasCostCapChanged(uint48 oldCapGwei, uint48 newCapGwei);
    event GasCostCapIncreaseProposed(uint48 newCapGwei, uint48 executeAfter);
    event GasCostCapIncreaseCancelled(uint48 newCapGwei);
    event SecurityDelayChanged(uint32 oldDelay, uint32 newDelay);
    event SecurityDelayDecreaseProposed(uint32 newDelay, uint48 executeAfter);
    event SecurityDelayDecreaseCancelled(uint32 newDelay);
    event AllowlistAddProposed(address indexed target, uint48 executeAfter);
    event AllowlistRemoved(address indexed target);
    event DepositWithdrawn(address indexed to, uint256 amount);
    event TokenDailyLimitChanged(address indexed token, uint256 oldLimit, uint256 newLimit);
    event TokenDailyLimitIncreaseProposed(address indexed token, uint256 newLimit, uint48 executeAfter);
    event TokenDailyLimitIncreaseCancelled(address indexed token, uint256 newLimit);

    error NotEntryPoint();
    error NotAuthorized();
    error LengthMismatch();
    error ForbiddenTarget(address target);
    error InvalidKey();
    error RotationNotRecorded();
    error NoPendingRotation();
    error RotationNotReady(uint48 executeAfter);
    error RootMismatch();
    error DailyLimitExceeded(uint256 limit, uint256 wouldSpend);
    error TokenDailyLimitExceeded(address token, uint256 limit, uint256 wouldSpend);
    error InvalidErc20Calldata();
    error InvalidDelay(uint32 delay);
    error InvalidGasCostCap(uint48 capGwei);
    error NothingPending();
    error InvalidLeaf(uint256 q);

    modifier onlyEntryPoint() {
        if (msg.sender != address(_entryPoint)) revert NotEntryPoint();
        _;
    }

    modifier onlySelfOrEntryPoint() {
        if (msg.sender != address(this) && msg.sender != address(_entryPoint)) revert NotAuthorized();
        _;
    }

    constructor(IEntryPoint entryPoint_, bytes16 I, bytes32 root, uint128 dailyLimit_) {
        if (address(entryPoint_) == address(0)) revert ForbiddenTarget(address(0));
        if (I == bytes16(0) || root == bytes32(0)) revert InvalidKey();
        _entryPoint = entryPoint_;
        lmsI = I;
        lmsRoot = root;
        _gasCostCapGwei = DEFAULT_GAS_COST_CAP_GWEI;
        _securityDelay = DEFAULT_SECURITY_DELAY;
        _dailyLimit = dailyLimit_;
        emit AccountInitialized(entryPoint_, I, root, dailyLimit_);
        emit KeyRotated(0, I, root);
    }

    receive() external payable {}

    function entryPoint() public view override returns (IEntryPoint) {
        return _entryPoint;
    }

    /// @notice The nonce a UserOp signed with leaf q of the key at epoch must carry.
    function nonceForLeaf(uint256 q) public view returns (uint256) {
        return nonceFor(keyEpoch, q);
    }

    function nonceFor(uint64 epoch, uint256 q) public pure returns (uint256) {
        if (q > type(uint32).max) revert InvalidLeaf(q);
        return ((uint256(epoch) << 32) | q) << 64;
    }

    // ---------------------------------------------------------------- execution

    function execute(address dest, uint256 value, bytes calldata data) external onlyEntryPoint {
        _call(dest, value, data);
    }

    function executeBatch(address[] calldata dest, uint256[] calldata value, bytes[] calldata data)
        external
        onlyEntryPoint
    {
        uint256 n = dest.length;
        if (value.length != n || data.length != n) revert LengthMismatch();
        for (uint256 i = 0; i < n; ++i) _call(dest[i], value[i], data[i]);
    }

    function addDeposit(uint256 amount) external onlySelfOrEntryPoint {
        _entryPoint.depositTo{value: amount}(address(this));
    }

    /// @notice Withdraw from the EntryPoint deposit. Counts against the daily limit like any other outflow.
    function withdrawDepositTo(address payable to, uint256 amount) external onlySelfOrEntryPoint {
        _chargeOutflow(to, amount);
        emit DepositWithdrawn(to, amount);
        _entryPoint.withdrawTo(to, amount);
    }

    // ---------------------------------------------------------------- key rotation

    /// @notice Only as the whole callData of a UserOp signed by the current key on a propose leaf. Its validation
    ///         records the proposal; this call starts the delay. A recorded proposal whose call never ran (for
    ///         example out of gas) has executeAfter 0: it blocks new proposals, cannot be finalized, and can be
    ///         cancelled like any other.
    function proposeKeyRotation(bytes16 I, bytes32 root) external onlyEntryPoint {
        if (_pendingRoot != root || _pendingI != I || _pendingKeyAfter != 0) revert RotationNotRecorded();
        uint48 executeAfter = uint48(block.timestamp + securityDelay());
        _pendingKeyAfter = executeAfter;
        emit KeyRotationProposed(keyEpoch + 1, I, root, executeAfter);
    }

    /// @notice Only as the whole callData of a UserOp signed by the current key while a rotation is pending. The
    ///         cancellation happens in validation; this call does nothing.
    function cancelKeyRotation() external view onlyEntryPoint {}

    /// @notice Activates the pending key. Reachable only as the top-level call of a UserOp signed by the pending key.
    function finalizeKeyRotation(bytes32 root) external onlyEntryPoint {
        uint48 executeAfter = _pendingKeyAfter;
        if (executeAfter == 0) revert NoPendingRotation();
        if (root != _pendingRoot) revert RootMismatch();
        if (block.timestamp < executeAfter) revert RotationNotReady(executeAfter);
        bytes16 I = _pendingI;
        delete _pendingI;
        delete _pendingRoot;
        delete _pendingKeyAfter;
        _finalizeTried = false;
        // The finalize UserOp itself consumed one leaf of the new key.
        _activateKey(I, root, 1);
    }

    function pendingKeyRotation() external view returns (bytes16 I, bytes32 root, uint48 executeAfter) {
        return (_pendingI, _pendingRoot, _pendingKeyAfter);
    }

    /// @notice True after the pending proposal's first included finalize, even if that finalize reverted (C-09).
    ///         Retries of the same proposal are refused until the owner cancels and proposes again.
    function finalizeTried() external view returns (bool) {
        return _finalizeTried;
    }

    // ---------------------------------------------------------------- policy

    function setDailyLimit(uint128 newLimit) external onlySelfOrEntryPoint {
        _settleLimit();
        uint128 current = _dailyLimit;
        if (newLimit <= current) {
            if (_pendingLimitAfter != 0) _cancelLimitIncrease();
            _dailyLimit = newLimit;
            emit DailyLimitChanged(current, newLimit);
        } else {
            uint48 executeAfter = uint48(block.timestamp + securityDelay());
            _pendingLimit = newLimit;
            _pendingLimitAfter = executeAfter;
            emit DailyLimitIncreaseProposed(newLimit, executeAfter);
        }
    }

    function cancelDailyLimitIncrease() external onlySelfOrEntryPoint {
        _settleLimit();
        if (_pendingLimitAfter == 0) revert NothingPending();
        _cancelLimitIncrease();
    }

    /// @notice Per-token ERC-20 daily outflow cap. Default 0: token transfer/approve is refused until a cap is set.
    ///         Raising a cap waits securityDelay; lowering is immediate and drops a pending raise of the same token.
    function setTokenDailyLimit(address token, uint256 newLimit) external onlySelfOrEntryPoint {
        if (token == address(0) || token == address(this) || token == address(_entryPoint)) revert ForbiddenTarget(token);
        _settleTokenLimit(token);
        TokenLimit storage t = _tokenLimit[token];
        uint256 current = t.limit;
        if (newLimit <= current) {
            if (t.pendingAfter != 0) _cancelTokenLimitIncrease(token);
            t.limit = newLimit;
            emit TokenDailyLimitChanged(token, current, newLimit);
        } else {
            uint48 executeAfter = uint48(block.timestamp + securityDelay());
            t.pendingLimit = newLimit;
            t.pendingAfter = executeAfter;
            emit TokenDailyLimitIncreaseProposed(token, newLimit, executeAfter);
        }
    }

    function cancelTokenDailyLimitIncrease(address token) external onlySelfOrEntryPoint {
        _settleTokenLimit(token);
        if (_tokenLimit[token].pendingAfter == 0) revert NothingPending();
        _cancelTokenLimitIncrease(token);
    }

    function setGasCostCap(uint48 newCapGwei) external onlySelfOrEntryPoint {
        if (newCapGwei < MIN_GAS_COST_CAP_GWEI) revert InvalidGasCostCap(newCapGwei);
        _settleGasCap();
        uint48 current = _gasCostCapGwei;
        if (newCapGwei <= current) {
            if (_pendingGasCapAfter != 0) _cancelGasCapIncrease();
            _gasCostCapGwei = newCapGwei;
            emit GasCostCapChanged(current, newCapGwei);
        } else {
            uint48 executeAfter = uint48(block.timestamp + securityDelay());
            _pendingGasCapGwei = newCapGwei;
            _pendingGasCapAfter = executeAfter;
            emit GasCostCapIncreaseProposed(newCapGwei, executeAfter);
        }
    }

    function cancelGasCostCapIncrease() external onlySelfOrEntryPoint {
        _settleGasCap();
        if (_pendingGasCapAfter == 0) revert NothingPending();
        _cancelGasCapIncrease();
    }

    function setSecurityDelay(uint32 newDelay) external onlySelfOrEntryPoint {
        if (newDelay < MIN_SECURITY_DELAY || newDelay > MAX_SECURITY_DELAY) revert InvalidDelay(newDelay);
        _settleDelay();
        uint32 current = _securityDelay;
        if (newDelay >= current) {
            if (_pendingDelayAfter != 0) _cancelDelayDecrease();
            _securityDelay = newDelay;
            emit SecurityDelayChanged(current, newDelay);
        } else {
            uint48 executeAfter = uint48(block.timestamp + current);
            _pendingDelay = newDelay;
            _pendingDelayAfter = executeAfter;
            emit SecurityDelayDecreaseProposed(newDelay, executeAfter);
        }
    }

    function cancelSecurityDelayDecrease() external onlySelfOrEntryPoint {
        _settleDelay();
        if (_pendingDelayAfter == 0) revert NothingPending();
        _cancelDelayDecrease();
    }

    /// @notice Adding a target is delayed; removing it (or a pending add) is immediate.
    function setAllowlisted(address target, bool allowed) external onlySelfOrEntryPoint {
        if (target == address(0) || target == address(this) || target == address(_entryPoint)) {
            revert ForbiddenTarget(target);
        }
        AllowEntry memory e = _allow[target];
        if (allowed) {
            if (_isAllowlisted(e)) return;
            uint48 executeAfter = uint48(block.timestamp + securityDelay());
            _allow[target] = AllowEntry(false, executeAfter);
            emit AllowlistAddProposed(target, executeAfter);
        } else {
            if (!e.allowed && e.pendingAfter == 0) return;
            delete _allow[target];
            emit AllowlistRemoved(target);
        }
    }

    // ---------------------------------------------------------------- views

    function dailyLimit() public view returns (uint128) {
        uint48 after_ = _pendingLimitAfter;
        return after_ != 0 && block.timestamp >= after_ ? _pendingLimit : _dailyLimit;
    }

    function pendingDailyLimit() external view returns (uint128 value, uint48 executeAfter) {
        return (_pendingLimit, _pendingLimitAfter);
    }

    function tokenDailyLimit(address token) public view returns (uint256) {
        TokenLimit storage t = _tokenLimit[token];
        uint48 after_ = t.pendingAfter;
        return after_ != 0 && block.timestamp >= after_ ? t.pendingLimit : t.limit;
    }

    function pendingTokenDailyLimit(address token) external view returns (uint256 value, uint48 executeAfter) {
        TokenLimit storage t = _tokenLimit[token];
        return (t.pendingLimit, t.pendingAfter);
    }

    function tokenSpentToday(address token) public view returns (uint256) {
        TokenLimit storage t = _tokenLimit[token];
        return t.period == block.timestamp / SPEND_PERIOD ? t.spent : 0;
    }

    function tokenRemainingToday(address token) external view returns (uint256) {
        uint256 limit = tokenDailyLimit(token);
        uint256 spent = tokenSpentToday(token);
        return spent >= limit ? 0 : limit - spent;
    }

    /// @notice The cap on (verificationGasLimit + callGasLimit + preVerificationGas) * maxFeePerGas for a UserOp
    ///         without a paymaster, in gwei.
    function gasCostCapGwei() public view returns (uint48) {
        uint48 after_ = _pendingGasCapAfter;
        return after_ != 0 && block.timestamp >= after_ ? _pendingGasCapGwei : _gasCostCapGwei;
    }

    /// @notice The cap that applies to propose, cancel and finalize UserOps: max(gasCostCapGwei(), 0.05 QMS).
    function rotationGasCostCapGwei() public view returns (uint48) {
        uint48 cap = gasCostCapGwei();
        return cap > ROTATION_GAS_COST_CAP_GWEI ? cap : ROTATION_GAS_COST_CAP_GWEI;
    }

    function pendingGasCostCap() external view returns (uint48 capGwei, uint48 executeAfter) {
        return (_pendingGasCapGwei, _pendingGasCapAfter);
    }

    function securityDelay() public view returns (uint32) {
        uint48 after_ = _pendingDelayAfter;
        return after_ != 0 && block.timestamp >= after_ ? _pendingDelay : _securityDelay;
    }

    function pendingSecurityDelay() external view returns (uint32 delay, uint48 executeAfter) {
        return (_pendingDelay, _pendingDelayAfter);
    }

    function isAllowlisted(address target) public view returns (bool) {
        return _isAllowlisted(_allow[target]);
    }

    function allowlistStatus(address target) external view returns (bool allowed, uint48 pendingAfter) {
        AllowEntry memory e = _allow[target];
        allowed = _isAllowlisted(e);
        pendingAfter = allowed ? 0 : e.pendingAfter;
    }

    function spentToday() public view returns (uint256) {
        return _spendPeriod == block.timestamp / SPEND_PERIOD ? _spentInPeriod : 0;
    }

    function remainingToday() external view returns (uint256) {
        uint256 limit = dailyLimit();
        uint256 spent = spentToday();
        return spent >= limit ? 0 : limit - spent;
    }

    function getDeposit() external view returns (uint256) {
        return _entryPoint.balanceOf(address(this));
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IERC165).interfaceId || id == type(IERC721Receiver).interfaceId
            || id == type(IERC1155Receiver).interfaceId;
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    // ---------------------------------------------------------------- validation

    function _requireFromEntryPoint() internal view override {
        if (msg.sender != address(_entryPoint)) revert NotEntryPoint();
    }

    /// @dev ERC-7562 friendly: reads only this account's storage, calls only the SHA-256 precompile, and never reads
    ///      block.timestamp (time conditions are returned as validAfter for the EntryPoint to enforce).
    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash)
        internal
        override
        returns (uint256)
    {
        bytes calldata sig = userOp.signature;
        if (sig.length != LMSVerifier.SIG_LEN) return SIG_VALIDATION_FAILED;
        uint256 nonce = userOp.nonce;
        // sequence must be 0 and the nonce key must name the signing leaf
        if (uint64(nonce) != 0 || uint32(nonce >> 64) != uint32(bytes4(sig[0:4]))) return SIG_VALIDATION_FAILED;
        uint256 epoch = nonce >> 96;
        uint64 current = keyEpoch;
        if (epoch == current) return _validateCurrentKey(userOp, userOpHash);
        if (epoch == uint256(current) + 1) return _validatePendingKey(userOp, userOpHash);
        return SIG_VALIDATION_FAILED;
    }

    /// @dev Leaf classes: 0..NORMAL_LEAVES-1 anything but key management, then PROPOSE_LEAVES leaves that can only
    ///      propose, then CANCEL_ONLY_LEAVES leaves that can only cancel. Cancel is also accepted on the other leaves.
    ///      Key management is applied here, after every check has passed, so an op that would do nothing never
    ///      validates and never spends a leaf.
    function _validateCurrentKey(PackedUserOperation calldata userOp, bytes32 userOpHash) internal returns (uint256) {
        uint256 q = uint32(bytes4(userOp.signature[0:4]));
        bytes calldata callData = userOp.callData;
        bytes4 selector = _selector(callData);
        bool isPropose = selector == this.proposeKeyRotation.selector;
        bool isCancel = selector == this.cancelKeyRotation.selector;
        if (isCancel) {
            if (callData.length != 4 || _pendingRoot == bytes32(0)) return SIG_VALIDATION_FAILED;
        } else if (isPropose) {
            if (q < NORMAL_LEAVES || q >= CANCEL_ONLY_LEAVES_START) return SIG_VALIDATION_FAILED;
            if (callData.length != 68 || _pendingRoot != bytes32(0)) return SIG_VALIDATION_FAILED;
            // bytes16 is left-aligned in its ABI word; dirty low bytes would not decode in the execution call
            if (uint128(uint256(bytes32(callData[4:36]))) != 0) return SIG_VALIDATION_FAILED;
            if (!_isUsableNewKey(bytes16(callData[4:20]), bytes32(callData[36:68]))) return SIG_VALIDATION_FAILED;
        } else if (q >= NORMAL_LEAVES || selector == this.finalizeKeyRotation.selector) {
            return SIG_VALIDATION_FAILED;
        }
        (bool gasOk, uint48 gasAfter) = _checkGasCost(userOp, isPropose || isCancel);
        if (!gasOk) return SIG_VALIDATION_FAILED;
        if (!LMSVerifier.verify(lmsI, lmsRoot, userOpHash, userOp.signature)) return SIG_VALIDATION_FAILED;
        leavesUsed += 1;
        if (isPropose) {
            bytes16 I = bytes16(callData[4:20]);
            bytes32 root = bytes32(callData[36:68]);
            _pendingI = I;
            _pendingRoot = root;
            _finalizeTried = false;
            emit KeyRotationRecorded(keyEpoch + 1, I, root);
        } else if (isCancel) {
            _clearPendingKey();
        }
        return gasAfter == 0 ? SIG_VALIDATION_SUCCESS : _packValidationData(false, 0, gasAfter);
    }

    /// @dev The only thing a pending key can sign is its own activation, valid from executeAfter on.
    function _validatePendingKey(PackedUserOperation calldata userOp, bytes32 userOpHash) internal returns (uint256) {
        if (uint32(bytes4(userOp.signature[0:4])) >= NORMAL_LEAVES) return SIG_VALIDATION_FAILED;
        uint48 executeAfter = _pendingKeyAfter;
        if (executeAfter == 0) return SIG_VALIDATION_FAILED;
        // One included finalize per proposal: the pending key has 1024 leaves, so without this a bundle of many
        // finalizes ahead of a cancel would make each of them revert in execution yet still be paid by the account.
        if (_finalizeTried) return SIG_VALIDATION_FAILED;
        bytes32 root = _pendingRoot;
        bytes calldata callData = userOp.callData;
        if (
            callData.length != 36 || bytes4(callData[0:4]) != this.finalizeKeyRotation.selector
                || bytes32(callData[4:36]) != root
        ) return SIG_VALIDATION_FAILED;
        (bool gasOk, uint48 gasAfter) = _checkGasCost(userOp, true);
        if (!gasOk) return SIG_VALIDATION_FAILED;
        if (!LMSVerifier.verify(_pendingI, root, userOpHash, userOp.signature)) return SIG_VALIDATION_FAILED;
        _finalizeTried = true;
        return _packValidationData(false, 0, gasAfter > executeAfter ? gasAfter : executeAfter);
    }

    function _selector(bytes calldata callData) internal pure returns (bytes4) {
        return callData.length >= 4 ? bytes4(callData[0:4]) : bytes4(0);
    }

    /// @dev maxFeePerGas must be non-zero, with or without a paymaster, so no operation is free; any real bundler
    ///      prices above zero. Without a paymaster the cost is also bounded, so a stolen key plus a hostile bundler
    ///      cannot drain the account through fees. A cost above the stored cap but within a pending raise is valid
    ///      only from that raise's executeAfter on (returned as validAfter, enforced by the EntryPoint). A rotation-safety
    ///      op (propose, cancel, finalize) is also valid at once up to ROTATION_GAS_COST_CAP_GWEI. A UserOp that
    ///      deploys the account is also valid at once up to DEPLOY_GAS_COST_CAP_GWEI.
    function _checkGasCost(PackedUserOperation calldata userOp, bool rotationOp) internal view returns (bool ok, uint48 validAfter) {
        uint256 maxFee = uint128(uint256(userOp.gasFees));
        if (maxFee == 0) return (false, 0);
        uint256 limits = uint256(userOp.accountGasLimits);
        // Rotation ops: hard per-field ceilings, also with a paymaster, so a rotation op cannot declare far more gas
        // than it uses (for example an inflated preVerificationGas, which is charged in full) and push its paid cost
        // up to the 0.05 QMS rotation cap.
        if (
            rotationOp
                && ((limits >> 128) > ROTATION_MAX_VERIFICATION_GAS || uint128(limits) > ROTATION_MAX_CALL_GAS
                    || userOp.preVerificationGas > ROTATION_MAX_PRE_VERIFICATION_GAS)
        ) return (false, 0);
        if (userOp.paymasterAndData.length != 0) return (true, 0);
        uint256 pvg = userOp.preVerificationGas;
        if (pvg > type(uint128).max) return (false, 0);
        uint256 gasLimit = (limits >> 128) + uint128(limits) + pvg;
        if (gasLimit <= (uint256(_gasCostCapGwei) * 1 gwei) / maxFee) return (true, 0);
        if (rotationOp && gasLimit <= (uint256(ROTATION_GAS_COST_CAP_GWEI) * 1 gwei) / maxFee) return (true, 0);
        if (userOp.initCode.length != 0 && gasLimit <= (uint256(DEPLOY_GAS_COST_CAP_GWEI) * 1 gwei) / maxFee) return (true, 0);
        uint48 pendingAfter = _pendingGasCapAfter;
        if (pendingAfter != 0 && gasLimit <= (uint256(_pendingGasCapGwei) * 1 gwei) / maxFee) return (true, pendingAfter);
        return (false, 0);
    }

    // ---------------------------------------------------------------- internals

    function _call(address target, uint256 value, bytes calldata data) internal {
        if (target == address(_entryPoint)) revert ForbiddenTarget(target);
        _chargeOutflow(target, value);
        _chargeTokenOutflow(target, data);
        (bool success, bytes memory result) = target.call{value: value}(data);
        if (!success) {
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        }
    }

    function _chargeOutflow(address to, uint256 value) internal {
        if (value == 0 || to == address(this) || _isAllowlisted(_allow[to])) return;
        uint256 period = block.timestamp / SPEND_PERIOD;
        uint256 spent = (_spendPeriod == period ? _spentInPeriod : 0) + value;
        uint256 limit = dailyLimit();
        if (spent > limit) revert DailyLimitExceeded(limit, spent);
        _spentInPeriod = uint128(spent);
        _spendPeriod = uint48(period);
    }

    /// @dev Decode ERC-20 transfer / transferFrom / approve / increaseAllowance and charge the per-token daily cap.
    ///      Self-calls are policy, not token outflow. Amount 0, sends to self, and allowlisted recipients/spenders
    ///      are not charged. A matching selector with truncated or dirty ABI encoding reverts.
    function _chargeTokenOutflow(address token, bytes calldata data) internal {
        if (token == address(this) || data.length < 4) return;
        bytes4 sel = bytes4(data[0:4]);
        address dest;
        uint256 amount;
        if (sel == ERC20_TRANSFER || sel == ERC20_APPROVE || sel == ERC20_INCREASE_ALLOWANCE) {
            if (data.length < 68) revert InvalidErc20Calldata();
            dest = _abiAddress(data[4:36]);
            amount = uint256(bytes32(data[36:68]));
        } else if (sel == ERC20_TRANSFER_FROM) {
            if (data.length < 100) revert InvalidErc20Calldata();
            dest = _abiAddress(data[36:68]);
            amount = uint256(bytes32(data[68:100]));
        } else {
            return;
        }
        if (amount == 0 || dest == address(this) || _isAllowlisted(_allow[dest])) return;
        // C-13: only transferFrom and approve collide with ERC-721. transfer and increaseAllowance stay capped.
        if ((sel == ERC20_TRANSFER_FROM || sel == ERC20_APPROVE) && _reportsErc721(token)) return;
        uint256 period = block.timestamp / SPEND_PERIOD;
        TokenLimit storage t = _tokenLimit[token];
        uint256 spent = (t.period == period ? t.spent : 0) + amount;
        uint256 limit = tokenDailyLimit(token);
        if (spent > limit) revert TokenDailyLimitExceeded(token, limit, spent);
        t.spent = spent;
        t.period = uint48(period);
    }

    /// @dev Full EIP-165 check for ERC-721: supportsInterface(0x01ffc9a7) == true, supportsInterface(0xffffffff) == false,
    ///      and supportsInterface(0x80ac58cd) == true. Copies at most 32 bytes and never reverts on non-boolean return data.
    function _reportsErc721(address token) internal view returns (bool) {
        return _supportsInterfaceSafe(token, ERC165_INTERFACE_ID)
            && !_supportsInterfaceSafe(token, ERC165_INVALID_ID)
            && _supportsInterfaceSafe(token, ERC721_INTERFACE_ID);
    }

    function _supportsInterfaceSafe(address target, bytes4 interfaceId) internal view returns (bool supported) {
        bytes4 sel = IERC165.supportsInterface.selector;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, sel)
            mstore(add(ptr, 4), interfaceId)
            mstore(0x00, 0)
            let ok := staticcall(30000, target, ptr, 36, 0x00, 32)
            supported := and(and(ok, gt(returndatasize(), 31)), eq(mload(0x00), 1))
        }
    }

    function _abiAddress(bytes calldata word) internal pure returns (address) {
        uint256 raw = uint256(bytes32(word));
        if (raw >> 160 != 0) revert InvalidErc20Calldata();
        return address(uint160(raw));
    }

    function _isAllowlisted(AllowEntry memory e) internal view returns (bool) {
        return e.allowed || (e.pendingAfter != 0 && block.timestamp >= e.pendingAfter);
    }

    function _isUsableNewKey(bytes16 I, bytes32 root) internal view returns (bool) {
        return I != bytes16(0) && root != bytes32(0) && root != lmsRoot && !retiredRoot[root];
    }

    function _activateKey(bytes16 I, bytes32 root, uint16 used) internal {
        retiredRoot[lmsRoot] = true;
        uint64 epoch = keyEpoch + 1;
        keyEpoch = epoch;
        lmsI = I;
        lmsRoot = root;
        leavesUsed = used;
        emit KeyRotated(epoch, I, root);
    }

    function _clearPendingKey() internal {
        emit KeyRotationCancelled(keyEpoch + 1, _pendingI, _pendingRoot);
        delete _pendingI;
        delete _pendingRoot;
        delete _pendingKeyAfter;
        _finalizeTried = false;
    }

    function _settleLimit() internal {
        uint48 after_ = _pendingLimitAfter;
        if (after_ != 0 && block.timestamp >= after_) {
            emit DailyLimitChanged(_dailyLimit, _pendingLimit);
            _dailyLimit = _pendingLimit;
            delete _pendingLimit;
            delete _pendingLimitAfter;
        }
    }

    function _cancelLimitIncrease() internal {
        emit DailyLimitIncreaseCancelled(_pendingLimit);
        delete _pendingLimit;
        delete _pendingLimitAfter;
    }

    function _settleTokenLimit(address token) internal {
        TokenLimit storage t = _tokenLimit[token];
        uint48 after_ = t.pendingAfter;
        if (after_ != 0 && block.timestamp >= after_) {
            emit TokenDailyLimitChanged(token, t.limit, t.pendingLimit);
            t.limit = t.pendingLimit;
            t.pendingLimit = 0;
            t.pendingAfter = 0;
        }
    }

    function _cancelTokenLimitIncrease(address token) internal {
        TokenLimit storage t = _tokenLimit[token];
        emit TokenDailyLimitIncreaseCancelled(token, t.pendingLimit);
        t.pendingLimit = 0;
        t.pendingAfter = 0;
    }

    function _settleGasCap() internal {
        uint48 after_ = _pendingGasCapAfter;
        if (after_ != 0 && block.timestamp >= after_) {
            emit GasCostCapChanged(_gasCostCapGwei, _pendingGasCapGwei);
            _gasCostCapGwei = _pendingGasCapGwei;
            delete _pendingGasCapGwei;
            delete _pendingGasCapAfter;
        }
    }

    function _cancelGasCapIncrease() internal {
        emit GasCostCapIncreaseCancelled(_pendingGasCapGwei);
        delete _pendingGasCapGwei;
        delete _pendingGasCapAfter;
    }

    function _settleDelay() internal {
        uint48 after_ = _pendingDelayAfter;
        if (after_ != 0 && block.timestamp >= after_) {
            emit SecurityDelayChanged(_securityDelay, _pendingDelay);
            _securityDelay = _pendingDelay;
            delete _pendingDelay;
            delete _pendingDelayAfter;
        }
    }

    function _cancelDelayDecrease() internal {
        emit SecurityDelayDecreaseCancelled(_pendingDelay);
        delete _pendingDelay;
        delete _pendingDelayAfter;
    }
}
