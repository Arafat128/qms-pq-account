// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

// Regression for Bug Hunter's recheck 2 of PQAccountV2 @ f7737fb, ported unchanged from recheck2/Recheck2.t.sol.
// Q3g documents N-01 (a cancel anywhere in a bundle defeats a finalize in the same bundle) and Q5a/Q5b document
// N-02 (at the gas-cap floor a cancel needs tight gas limits or a paymaster). Q4a-Q4c use real EntryPoint nonces.
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {TestPaymasterAcceptAll} from "account-abstraction/test/TestPaymasterAcceptAll.sol";
import {Vm} from "forge-std/Vm.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

contract Recheck2RegressionTest is V2TestBase {
    address payable internal thief = payable(makeAddr("thief"));
    bytes32 internal constant UOPEVENT = keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");

    function setUp() public {
        setUpV2();
    }

    // ------------------------------------------------------------ helpers
    function mk(string memory dir, uint64 epoch, uint256 q, bytes memory cd) internal returns (PackedUserOperation memory o) {
        o = buildOp(account.nonceFor(epoch, q), cd);
        o.signature = lmsSignDir(dir, q, ep.getUserOpHash(o));
    }

    function proposeC() internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT));
    }

    function proposeB() internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT));
    }

    function cancelCall() internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.cancelKeyRotation, ());
    }

    function noop() internal view returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.execute, (thief, 0, ""));
    }

    function bundle(PackedUserOperation[] memory ops) internal returns (Vm.Log[] memory logs) {
        vm.recordLogs();
        vm.prank(beneficiary, beneficiary);
        ep.handleOps(ops, beneficiary);
        logs = vm.getRecordedLogs();
    }

    function one(PackedUserOperation memory o) internal returns (Vm.Log[] memory) {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = o;
        return bundle(ops);
    }

    /// @dev success flag of the i-th UserOperationEvent in the logs
    function execOk(Vm.Log[] memory logs, uint256 i) internal pure returns (bool) {
        uint256 seen;
        for (uint256 k = 0; k < logs.length; k++) {
            if (logs[k].topics[0] == UOPEVENT) {
                if (seen == i) {
                    (, bool ok,,) = abi.decode(logs[k].data, (uint256, bool, uint256, uint256));
                    return ok;
                }
                seen++;
            }
        }
        revert("no event");
    }

    function fails(PackedUserOperation memory o, string memory reason) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = o;
        vm.prank(thief, thief);
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, reason));
        ep.handleOps(ops, thief);
    }

    function pendingRoot() internal view returns (bytes32 r) {
        (, r,) = account.pendingKeyRotation();
    }

    function pendingAfter() internal view returns (uint48 a) {
        (,, a) = account.pendingKeyRotation();
    }

    function used(uint256 q) internal view returns (bool) {
        return uint64(ep.getNonce(address(account), uint192(q))) != 0;
    }

    function usedE(uint64 e, uint256 q) internal view returns (bool) {
        return uint64(ep.getNonce(address(account), uint192((uint256(e) << 32) | q))) != 0;
    }

    function setGas(PackedUserOperation memory o, uint256 vgl, uint256 cgl, uint256 pvg, uint256 maxFee)
        internal
        returns (PackedUserOperation memory)
    {
        o.accountGasLimits = bytes32((vgl << 128) | cgl);
        o.preVerificationGas = pvg;
        o.gasFees = bytes32((maxFee << 128) | maxFee);
        return o;
    }

    function resign(PackedUserOperation memory o, string memory dir, uint256 q) internal returns (PackedUserOperation memory) {
        o.signature = lmsSignDir(dir, q, ep.getUserOpHash(o));
        return o;
    }

    // ------------------------------------------------------------ Q3: bundles and execution reverting after validation

    function test_Q3a_bundleProposeThenCancel() public {
        PackedUserOperation[] memory ops = new PackedUserOperation[](2);
        ops[0] = mk(KEY_DIR, 0, 1008, proposeC());
        ops[1] = mk(KEY_DIR, 0, 1016, cancelCall());
        Vm.Log[] memory logs = bundle(ops);
        emit log_named_string("propose execution ok", execOk(logs, 0) ? "yes" : "no (reverted)");
        emit log_named_string("cancel execution ok", execOk(logs, 1) ? "yes" : "no");
        assertEq(pendingRoot(), bytes32(0), "cancel after propose in one bundle clears it");
        assertTrue(used(1008) && used(1016));
    }

    function test_Q3b_bundleCancelThenPropose() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        PackedUserOperation[] memory ops = new PackedUserOperation[](2);
        ops[0] = mk(KEY_DIR, 0, 1016, cancelCall());
        ops[1] = mk(KEY_DIR, 0, 1009, proposeB());
        bundle(ops);
        assertEq(pendingRoot(), B_ROOT);
        assertEq(pendingAfter(), block.timestamp + 48 hours);
    }

    function test_Q3c_bundleProposeThenSecondPropose_revertsWholeBundle() public {
        PackedUserOperation[] memory ops = new PackedUserOperation[](2);
        ops[0] = mk(KEY_DIR, 0, 1008, proposeC());
        ops[1] = mk(KEY_DIR, 0, 1009, proposeB());
        vm.prank(thief, thief);
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 1, "AA24 signature error"));
        ep.handleOps(ops, thief);
        assertEq(pendingRoot(), bytes32(0));
        assertFalse(used(1008) || used(1009), "nothing spent");
        one(ops[0]);
        assertEq(pendingRoot(), C_ROOT);
    }

    function test_Q3d_bundleCancelThenSecondCancel_revertsWholeBundle() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        PackedUserOperation[] memory ops = new PackedUserOperation[](2);
        ops[0] = mk(KEY_DIR, 0, 1016, cancelCall());
        ops[1] = mk(KEY_DIR, 0, 1017, cancelCall());
        vm.prank(thief, thief);
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 1, "AA24 signature error"));
        ep.handleOps(ops, thief);
        assertEq(pendingRoot(), C_ROOT, "still pending, owner resubmits alone");
        one(ops[1]);
        assertEq(pendingRoot(), bytes32(0));
    }

    function test_Q3e_thiefCancelsOwnerProposalAndProposesInSameBundle() public {
        one(mk(KEY_DIR, 0, 1008, proposeB()));
        PackedUserOperation[] memory ops = new PackedUserOperation[](3);
        ops[0] = mk(KEY_DIR, 0, 1016, cancelCall());
        ops[1] = mk(KEY_DIR, 0, 1009, proposeC());
        ops[2] = mk(KEY_DIR, 0, 3, noop());
        bundle(ops);
        assertEq(pendingRoot(), C_ROOT);
    }

    function test_Q3f_proposeExecutionOutOfGas_halfPendingThenCancelExecutionOutOfGas() public {
        PackedUserOperation memory p = setGas(mk(KEY_DIR, 0, 1008, proposeC()), 450_000, 1_000, 100_000, 2 gwei);
        resign(p, KEY_DIR, 1008);
        Vm.Log[] memory logs = one(p);
        assertFalse(execOk(logs, 0), "propose execution should run out of gas");
        assertEq(pendingRoot(), C_ROOT, "recorded in validation");
        assertEq(pendingAfter(), 0, "delay never started");
        vm.warp(block.timestamp + 30 days);
        fails(mk(KEY_C, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (C_ROOT))), "AA24 signature error");
        fails(mk(KEY_DIR, 0, 1009, proposeB()), "AA24 signature error");
        // cancel whose execution runs out of gas still cancels (effect is in validation)
        PackedUserOperation memory c = setGas(mk(KEY_DIR, 0, 1016, cancelCall()), 450_000, 100, 100_000, 2 gwei);
        resign(c, KEY_DIR, 1016);
        logs = one(c);
        emit log_named_string("cancel execution ok", execOk(logs, 0) ? "yes" : "no (reverted)");
        assertEq(pendingRoot(), bytes32(0), "cancelled in validation");
    }

    function test_Q3g_finalizeAfterCancelInSameBundle() public {
        one(mk(KEY_DIR, 0, 1008, proposeB()));
        vm.warp(block.timestamp + 48 hours);
        PackedUserOperation[] memory ops = new PackedUserOperation[](2);
        ops[0] = mk(KEY_DIR, 0, 1016, cancelCall());
        ops[1] = mk(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 1, "AA24 signature error"));
        ep.handleOps(ops, beneficiary);
        // reverse order is impossible too: after finalize the epoch changed, cancel nonce is old epoch
        PackedUserOperation[] memory ops2 = new PackedUserOperation[](2);
        ops2[0] = mk(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        ops2[1] = mk(KEY_DIR, 0, 1016, cancelCall());
        // cancel is applied in validation, and ALL validations run before ANY execution, so a cancel placed
        // after the finalize still clears the proposal before finalizeKeyRotation runs
        Vm.Log[] memory logs = bundle(ops2);
        emit log_named_string("finalize (1st in bundle) execution ok", execOk(logs, 0) ? "yes" : "no (reverted)");
        emit log_named_string("cancel (2nd in bundle) execution ok", execOk(logs, 1) ? "yes" : "no");
        assertEq(account.keyEpoch(), 0, "finalize defeated by a later cancel in the same bundle");
        assertEq(pendingRoot(), bytes32(0));
        // redo the proposal and finalize alone
        one(mk(KEY_DIR, 0, 1009, proposeB()));
        vm.warp(block.timestamp + 48 hours);
        one(mk(KEY_B, 1, 1, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)))); // leaf 0 of B was consumed by the failed finalize
        assertEq(account.lmsRoot(), B_ROOT);
        assertEq(account.keyEpoch(), 1);
    }

    // ------------------------------------------------------------ Q4: leaf accounting of the cancel-only reserve

    function test_Q4a_tightCase_realNonces_cancelOnEveryLeafClass() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        // thief burns normal leaves while its proposal is pending
        for (uint256 q = 0; q < 3; q++) one(mk(KEY_DIR, 0, q, noop()));
        setLeavesUsed(account, 1008);
        // cycle 1: owner cancels on a NORMAL leaf (3); cycle 2: thief cancels on a PROPOSE leaf (1010)
        one(mk(KEY_DIR, 0, 3, cancelCall()));
        one(mk(KEY_DIR, 0, 1009, proposeC()));
        one(mk(KEY_DIR, 0, 1010, cancelCall()));
        one(mk(KEY_DIR, 0, 1011, proposeC()));
        // cycles 3..7: cancels on cancel-only leaves 1016..1020
        uint256 cq = 1016;
        for (uint256 pq = 1012; pq <= 1015; pq++) {
            one(mk(KEY_DIR, 0, cq++, cancelCall()));
            one(mk(KEY_DIR, 0, pq, proposeC()));
        }
        // all 8 propose leaves spent? 1008,1009,1010(cancel),1011..1015 = 8
        // 1010 was spent by a cancel, so only 7 proposals happened; no propose leaf is left for an 8th
        for (uint256 q = 1008; q < 1016; q++) assertTrue(used(q), "propose leaf unused");
        assertEq(pendingRoot(), C_ROOT);
        uint256 freeCancelOnly;
        for (uint256 q = 1016; q < 1024; q++) if (!used(q)) freeCancelOnly++;
        emit log_named_uint("cancel-only leaves still unused while the last proposal is pending", freeCancelOnly);
        assertEq(freeCancelOnly, 4);
        // no further proposal possible
        fails(mk(KEY_DIR, 0, 1014, proposeB()), "AA25 invalid account nonce");
        // owner cancels on the last cancel-only leaf
        one(mk(KEY_DIR, 0, 1023, cancelCall()));
        assertEq(pendingRoot(), bytes32(0));
        vm.warp(block.timestamp + 48 hours + 1);
        fails(mk(KEY_C, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (C_ROOT))), "AA24 signature error");
        assertEq(account.keyEpoch(), 0);
    }

    function test_Q4b_worstCase_allCancelsOnCancelOnlyLeaves() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        setLeavesUsed(account, 1008);
        for (uint256 i = 1; i < 8; i++) {
            one(mk(KEY_DIR, 0, 1015 + i, cancelCall()));
            one(mk(KEY_DIR, 0, 1008 + i, proposeC()));
        }
        assertEq(pendingRoot(), C_ROOT);
        uint256 freeCancelOnly;
        for (uint256 q = 1016; q < 1024; q++) if (!used(q)) freeCancelOnly++;
        emit log_named_uint("worst case: cancel-only leaves unused while pending", freeCancelOnly);
        assertEq(freeCancelOnly, 1);
        assertFalse(used(1023));
        // a normal op cannot use the last cancel-only leaf, and no proposal can
        fails(mk(KEY_DIR, 0, 1023, noop()), "AA24 signature error");
        one(mk(KEY_DIR, 0, 1023, cancelCall()));
        assertEq(pendingRoot(), bytes32(0));
    }

    function test_Q4c_afterEpochChangeReserveIsFresh() public {
        one(mk(KEY_DIR, 0, 1008, proposeB()));
        one(mk(KEY_DIR, 0, 1016, cancelCall()));
        one(mk(KEY_DIR, 0, 1009, proposeB()));
        vm.warp(block.timestamp + 48 hours);
        one(mk(KEY_B, 1, 1, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)))); // leaf 0 of B was consumed by the failed finalize
        assertEq(account.keyEpoch(), 1);
        assertFalse(usedE(1, 1016), "nonce key 1016 of epoch 1 unused");
        one(mk(KEY_B, 1, 1008, proposeC()));
        one(mk(KEY_B, 1, 1016, cancelCall()));
        assertEq(pendingRoot(), bytes32(0));
    }

    // ------------------------------------------------------------ Q5: gas cap, daily limit, paymaster

    function test_Q5a_minGasCapNoLongerBlocksCancel_V23() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        // thief lowers the gas cap to the floor with its own op
        one(mk(KEY_DIR, 0, 0, abi.encodeCall(PQAccountV2.execute, (address(account), 0, abi.encodeCall(PQAccountV2.setGasCostCap, (1_000_000))))));
        assertEq(account.gasCostCapGwei(), 1_000_000);
        // V2.3: a cancel with the test defaults (850k gas * 2 gwei = 0.0017 QMS > 0.001) is still valid under the
        // 0.05 QMS rotation cap. Before V2.3 this failed (N-02).
        PackedUserOperation memory d = mk(KEY_DIR, 0, 1017, cancelCall());
        one(d);
        assertEq(pendingRoot(), bytes32(0), "default-limit cancel passes the rotation cap");
        one(mk(KEY_DIR, 0, 1009, proposeC()));
        // owner cancel with tight limits at the current testnet gas price (~0.1 gwei)
        PackedUserOperation memory c = setGas(buildOp(account.nonceFor(0, 1016), cancelCall()), 320_000, 60_000, 60_000, 0.2 gwei);
        resign(c, KEY_DIR, 1016);
        uint256 g = gasleft();
        one(c);
        emit log_named_uint("handleOps gas (tight cancel)", g - gasleft());
        assertEq(pendingRoot(), bytes32(0), "tight-limit cancel passes the floor cap");
    }

    function test_Q5b_minGasCapAndHighFee_paymasterCancelWorks() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        one(mk(KEY_DIR, 0, 0, abi.encodeCall(PQAccountV2.execute, (address(account), 0, abi.encodeCall(PQAccountV2.setGasCostCap, (1_000_000))))));
        // V2.3: fee level where even tight limits exceed the 0.05 QMS rotation cap: 440k * 120 gwei = 0.0528 QMS
        PackedUserOperation memory c = setGas(buildOp(account.nonceFor(0, 1016), cancelCall()), 320_000, 60_000, 60_000, 120 gwei);
        resign(c, KEY_DIR, 1016);
        fails(c, "AA24 signature error");
        TestPaymasterAcceptAll pm = new TestPaymasterAcceptAll(ep);
        vm.deal(address(this), 1 ether);
        ep.depositTo{value: 1 ether}(address(pm));
        c.paymasterAndData = abi.encodePacked(address(pm), bytes16(uint128(100_000)), bytes16(uint128(100_000)));
        resign(c, KEY_DIR, 1016);
        one(c);
        assertEq(pendingRoot(), bytes32(0), "paymaster cancel skips the cap");
    }

    function test_Q5c_dailyLimitZeroDoesNotBlockCancel() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        one(mk(KEY_DIR, 0, 0, abi.encodeCall(PQAccountV2.execute, (address(account), 0, abi.encodeCall(PQAccountV2.setDailyLimit, (0))))));
        assertEq(account.dailyLimit(), 0);
        one(mk(KEY_DIR, 0, 1016, cancelCall()));
        assertEq(pendingRoot(), bytes32(0));
    }

    function test_Q5d_drainedAccount_cancelPaidFromEntryPointDeposit() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        vm.deal(address(account), 0);
        vm.deal(address(this), 1 ether);
        ep.depositTo{value: 0.1 ether}(address(account));
        one(mk(KEY_DIR, 0, 1016, cancelCall()));
        assertEq(pendingRoot(), bytes32(0));
    }

    function test_Q5e_measureCancelGas() public {
        one(mk(KEY_DIR, 0, 1008, proposeC()));
        PackedUserOperation memory c = mk(KEY_DIR, 0, 1016, cancelCall());
        bytes32 h = ep.getUserOpHash(c);
        vm.prank(address(ep));
        uint256 g = gasleft();
        account.validateUserOp(c, h, 0);
        emit log_named_uint("validateUserOp gas, cancel", g - gasleft());
    }

    // ------------------------------------------------------------ Q2: validation-time storage writes, observed via logs/state
    function test_Q2_stateWrittenDuringValidation() public {
        PackedUserOperation memory p = mk(KEY_DIR, 0, 1008, proposeC());
        bytes32 hp = ep.getUserOpHash(p);
        vm.prank(address(ep), address(ep));
        account.validateUserOp(p, hp, 0);
        assertEq(pendingRoot(), C_ROOT, "proposal recorded by validateUserOp itself");
        assertEq(account.leavesUsed(), 1);
        PackedUserOperation memory c = mk(KEY_DIR, 0, 1016, cancelCall());
        bytes32 hc = ep.getUserOpHash(c);
        vm.prank(address(ep), address(ep));
        account.validateUserOp(c, hc, 0);
        assertEq(pendingRoot(), bytes32(0), "cancel applied by validateUserOp itself");
    }
}
