// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

/// @dev Regression for QMS-01 (Bug Hunter PoC EmergencyTakeover.poc.t.sol). A thief holding the current key could burn
///      leaves with zero-fee UserOps, call rotateKeyEmergency once leavesUsed reached 896, wipe the owner's pending
///      rotation, lock the owner out and drain the account after the delay. The old selector is encoded by hand so
///      this file compiles against the vulnerable contract too (where every test here fails).
contract EmergencyTakeoverRegressionTest is V2TestBase {
    bytes4 internal constant OLD_EMERGENCY = bytes4(keccak256("rotateKeyEmergency(bytes16,bytes32)"));
    address payable internal thief = payable(makeAddr("thief"));

    function setUp() public {
        setUpV2();
    }

    function zeroFeeOp(string memory dir, uint64 epoch, uint256 q, bytes memory callData)
        internal
        returns (PackedUserOperation memory op)
    {
        op = buildOp(account.nonceFor(epoch, q), callData);
        op.gasFees = bytes32(0);
        op.signature = lmsSignDir(dir, q, ep.getUserOpHash(op));
    }

    function expectRejected(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.expectRevert(failedOp("AA24 signature error"));
        vm.prank(thief, thief);
        ep.handleOps(ops, thief);
    }

    function leafConsumed(uint64 epoch, uint256 q) internal view returns (bool) {
        return uint64(ep.getNonce(address(account), uint192(account.nonceFor(epoch, q) >> 64))) != 0;
    }

    function test_zeroFeeUserOpRejected() public {
        expectRejected(zeroFeeOp(KEY_DIR, 0, 0, transferCall(thief, 0)));
        expectRejected(zeroFeeOp(KEY_DIR, 0, 1008, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        assertEq(account.leavesUsed(), 0, "no leaf counted");
        assertFalse(leafConsumed(0, 0), "leaf 0 still unused");

        // the pending key's activation is held to the same rule
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 48 hours);
        expectRejected(zeroFeeOp(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        assertEq(account.keyEpoch(), 0);

        // the same operations with a normal fee go through
        submit(signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        assertEq(account.lmsRoot(), B_ROOT);
        submit(signedOpDir(KEY_B, 1, 1, transferCall(recipient, 1)));
        assertEq(recipient.balance, 1);
    }

    function test_noImmediateRotationPath() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        setLeavesUsed(account, 1000);
        bytes memory emergency = abi.encodeWithSelector(OLD_EMERGENCY, C_I, C_ROOT);

        vm.prank(address(ep));
        (bool ok,) = address(account).call(emergency);
        assertFalse(ok, "immediate rotation reachable from the EntryPoint");

        // reserved leaf: no longer key management, so validation fails and the leaf is not spent
        expectRejected(signedOp(1009, emergency));
        assertFalse(leafConsumed(0, 1009));

        // normal leaf: validation passes, the call itself reverts, nothing changes
        submit(signedOp(7, emergency));
        assertEq(account.keyEpoch(), 0);
        assertEq(account.lmsRoot(), TEST_ROOT);
        (, bytes32 pendRoot,) = account.pendingKeyRotation();
        assertEq(pendRoot, B_ROOT, "owner's pending rotation kept");
    }

    /// @dev Bug Hunter's scenario end to end, plus the moves a thief still has with a shared key. The owner, who still
    ///      holds the same key, can always cancel the thief's proposals and loosenings within the delay.
    function test_thiefCannotTakeOverOrDrain() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));

        // 1) free burns are gone; paid burns are simulated
        expectRejected(zeroFeeOp(KEY_DIR, 0, 0, transferCall(thief, 0)));
        setLeavesUsed(account, 896);

        // 2) the immediate rotation is gone
        submit(signedOp(10, abi.encodeWithSelector(OLD_EMERGENCY, C_I, C_ROOT)));
        assertEq(account.lmsRoot(), TEST_ROOT, "thief key must not be active");

        // 3) the thief uses the delayed paths instead: cancel the owner's rotation, propose its own key, raise the limit
        submit(signedOp(1010, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        submit(signedOp(1011, abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT))));
        submit(signedOp(11, abi.encodeCall(PQAccountV2.setDailyLimit, (type(uint128).max))));

        // 4) the owner reacts within the delay: cancel the thief's key, drop the limit to zero (drops the raise)
        submit(signedOp(1012, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        submit(signedOp(12, abi.encodeCall(PQAccountV2.setDailyLimit, (0))));
        (uint128 pendLimit, uint48 pendAfter) = account.pendingDailyLimit();
        assertEq(pendLimit, 0);
        assertEq(pendAfter, 0);

        // 5) after the delay the thief can neither activate its key nor drain
        vm.warp(block.timestamp + 48 hours + 1);
        expectRejected(signedOpDir(KEY_C, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (C_ROOT))));
        uint256 bal = address(account).balance;
        submit(signedOp(13, transferCall(thief, bal / 2)));
        assertEq(thief.balance, 0, "nothing reached the thief");
        assertEq(account.keyEpoch(), 0);

        // 6) once the thief stops, the owner's own rotation completes
        submit(signedOp(1013, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 48 hours);
        submit(signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        assertEq(account.lmsRoot(), B_ROOT);
        assertTrue(account.retiredRoot(TEST_ROOT), "stolen key retired");
    }
}
