// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {BaseAccount} from "account-abstraction/core/BaseAccount.sol";
import {SIG_VALIDATION_FAILED, SIG_VALIDATION_SUCCESS} from "account-abstraction/core/Helpers.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {LMSVerifier} from "./LMSVerifier.sol";

/// @title PQAccount
/// @notice ERC-4337 (EntryPoint v0.7) account controlled only by an LMS-H10/W4 key. There is no ECDSA owner.
/// @dev One-time-key safety on chain: the LMS leaf index q is bound to the 2D nonce. A userOp must use
///      nonce key = (keyEpoch << 32 | q) with sequence 0, so the EntryPoint accepts each leaf at most once.
///      Leaves can be skipped (a reserved-but-dropped op never blocks the account). rotateKey bumps keyEpoch,
///      so a new key never collides with nonce keys already consumed by the old one.
contract PQAccount is BaseAccount {
    IEntryPoint private immutable _entryPoint;

    bytes16 public lmsI;
    uint64 public keyEpoch;
    bytes32 public lmsRoot;

    event LmsKeyRotated(uint64 indexed epoch, bytes16 I, bytes32 root);

    error NotEntryPoint();
    error NotSelf();
    error LengthMismatch();
    error InvalidKey();
    error InvalidEntryPoint();

    constructor(IEntryPoint entryPoint_, bytes16 I, bytes32 root) {
        if (address(entryPoint_) == address(0)) revert InvalidEntryPoint();
        if (I == bytes16(0) || root == bytes32(0)) revert InvalidKey();
        _entryPoint = entryPoint_;
        lmsI = I;
        lmsRoot = root;
        emit LmsKeyRotated(0, I, root);
    }

    receive() external payable {}

    function entryPoint() public view override returns (IEntryPoint) {
        return _entryPoint;
    }

    /// @notice The nonce a userOp signed with leaf `q` of the current key must carry.
    function nonceForLeaf(uint256 q) public view returns (uint256) {
        return ((uint256(keyEpoch) << 32) | q) << 64;
    }

    function execute(address dest, uint256 value, bytes calldata data) external {
        if (msg.sender != address(_entryPoint)) revert NotEntryPoint();
        _call(dest, value, data);
    }

    function executeBatch(address[] calldata dest, uint256[] calldata value, bytes[] calldata data) external {
        if (msg.sender != address(_entryPoint)) revert NotEntryPoint();
        if (dest.length != data.length || value.length != data.length) revert LengthMismatch();
        for (uint256 i = 0; i < dest.length; i++) _call(dest[i], value[i], data[i]);
    }

    /// @notice Install a fresh LMS key (e.g. before the 1024 leaves run out). Only callable by the account itself,
    ///         i.e. through a userOp signed with the current key.
    function rotateKey(bytes16 I, bytes32 root) external {
        if (msg.sender != address(this)) revert NotSelf();
        if (I == bytes16(0) || root == bytes32(0)) revert InvalidKey();
        uint64 epoch = keyEpoch + 1;
        keyEpoch = epoch;
        lmsI = I;
        lmsRoot = root;
        emit LmsKeyRotated(epoch, I, root);
    }

    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash)
        internal
        view
        override
        returns (uint256)
    {
        bytes calldata sig = userOp.signature;
        if (sig.length != LMSVerifier.SIG_LEN) return SIG_VALIDATION_FAILED;
        if (userOp.nonce != nonceForLeaf(uint32(bytes4(sig[0:4])))) return SIG_VALIDATION_FAILED;
        return LMSVerifier.verify(lmsI, lmsRoot, userOpHash, sig) ? SIG_VALIDATION_SUCCESS : SIG_VALIDATION_FAILED;
    }

    function _call(address target, uint256 value, bytes memory data) private {
        (bool success, bytes memory result) = target.call{value: value}(data);
        if (!success) {
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        }
    }
}
