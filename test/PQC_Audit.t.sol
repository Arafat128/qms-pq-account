// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {SIG_VALIDATION_FAILED} from "account-abstraction/core/Helpers.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";
import {PQAccount} from "../src/PQAccount.sol";

/// @title PQC_Audit
/// @notice Regression tests for QMS PQ Account contracts audit (PQC-01, PQC-02, PQC-03, PQC-05).
///         Each test FAILS on unmodified bf15448 and PASSES with the minimal fix in fixes.patch.
contract PQC_AuditTest is V2TestBase {
    function setUp() public {
        setUpV2();
    }

    /// @notice PQC-01: _validatePendingKey must reject finalizeKeyRotation signed with a cancel-only
    ///         (1016..1023) or propose (1008..1015) leaf of the new key; otherwise finalizing with q=1016
    ///         consumes a cancel-only leaf of the new epoch, leaving 7 cancel-only leaves vs 8 propose leaves
    ///         and breaking the core anti-takeover invariant.
    function test_PQC01_finalizeRejectsReservedLeaves() public {
        // 1. Propose key B using a valid propose leaf (1008)
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(T0 + account.DEFAULT_SECURITY_DELAY());

        // 2. Finalize signed with cancel-only leaf q=1016 of key B must be rejected in validation
        PackedUserOperation memory cancelLeafFinalize =
            signedOpDir(KEY_B, 1, 1016, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        uint256 vCancel = validate(cancelLeafFinalize, ep.getUserOpHash(cancelLeafFinalize));
        assertEq(vCancel, SIG_VALIDATION_FAILED, "finalize on cancel-only leaf 1016 must fail validation");

        // 3. Finalize signed with propose leaf q=1008 of key B must also be rejected in validation
        PackedUserOperation memory proposeLeafFinalize =
            signedOpDir(KEY_B, 1, 1008, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        uint256 vPropose = validate(proposeLeafFinalize, ep.getUserOpHash(proposeLeafFinalize));
        assertEq(vPropose, SIG_VALIDATION_FAILED, "finalize on propose leaf 1008 must fail validation");

        // 4. Finalize signed with normal leaf q=0 of key B still succeeds end-to-end
        submit(signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        assertEq(account.keyEpoch(), 1);
        assertEq(account.lmsRoot(), B_ROOT);
    }

    /// @notice PQC-01 end-to-end via EntryPoint: submitting finalize on cancel-only leaf 1016 must revert AA24
    ///         so leaf 1016 of epoch 1 is never consumed before activation.
    function test_PQC01_entryPointRejectsFinalizeOnCancelOnlyLeaf() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(T0 + account.DEFAULT_SECURITY_DELAY());

        PackedUserOperation memory badFinalize =
            signedOpDir(KEY_B, 1, 1016, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(badFinalize);

        // Cancel-only leaf 1016 of epoch 1 remains unconsumed on EntryPoint
        assertEq(ep.getNonce(address(account), uint192((uint256(1) << 32) | 1016)) & type(uint64).max, 0);
    }

    /// @notice PQC-02: allowlistStatus(target) must return pendingAfter == 0 once the target is allowlisted.
    function test_PQC02_allowlistStatusClearsPendingAfterMaturation() public {
        vm.prank(address(ep));
        account.setAllowlisted(recipient, true);

        (bool allowedBefore, uint48 pendingBefore) = account.allowlistStatus(recipient);
        assertFalse(allowedBefore);
        assertEq(pendingBefore, uint48(T0 + account.DEFAULT_SECURITY_DELAY()));

        vm.warp(T0 + account.DEFAULT_SECURITY_DELAY());

        (bool allowedAfter, uint48 pendingAfter) = account.allowlistStatus(recipient);
        assertTrue(allowedAfter, "target should be allowlisted after delay");
        assertEq(pendingAfter, 0, "pendingAfter must be 0 once allowlist entry has matured");
    }

    /// @notice PQC-03: nonceFor / nonceForLeaf must reject q > type(uint32).max so q cannot alias into epoch bits.
    function test_PQC03_nonceForRejectsEpochAliasingLeaf() public {
        vm.expectRevert();
        account.nonceFor(0, uint256(1) << 32);

        vm.expectRevert();
        account.nonceForLeaf(uint256(type(uint32).max) + 1);
    }

    /// @notice PQC-05: Legacy V1 PQAccount must reject zero key in constructor and rotateKey.
    function test_PQC05_v1RejectsZeroKey() public {
        PQAccount v1 = new PQAccount(IEntryPoint(address(ep)), TEST_I, TEST_ROOT);

        vm.prank(address(v1));
        vm.expectRevert();
        v1.rotateKey(bytes16(0), bytes32(0));

        vm.expectRevert();
        new PQAccount(IEntryPoint(address(ep)), bytes16(0), bytes32(0));
    }
}
