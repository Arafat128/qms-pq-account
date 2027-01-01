// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

// R5 integration: adversarial checks of the PQAccountV2.3 rotation gas cost cap.
// - a thief holding the key tries every order of lowering the cap, proposing and spamming cancels;
// - the owner's cancel still lands at up to 113 gwei with the wallet's tight cancel limits;
// - rotation ops cannot drain more than 0.8 QMS of fees per key epoch (including failed finalizes);
// - an execute()/executeBatch() that wraps key management is an ordinary op under the normal cap;
// - a hostile paymaster cannot reenter key management or grief a sponsored cancel.
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {BasePaymaster} from "account-abstraction/core/BasePaymaster.sol";
import {Vm} from "forge-std/Vm.sol";
import {Test} from "forge-std/Test.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

/// @dev Hostile paymaster: sponsors anything, and on every callback tries to cancel, propose, finalize, lower the
///      cap or run the account's execute directly. Optionally burns all postOp gas or reverts in postOp.
contract HostilePaymaster is BasePaymaster {
    PQAccountV2 public account;
    bytes16 public newI;
    bytes32 public newRoot;
    uint256 public callbacks;
    uint256 public succeeded;
    bool public burnPostOp;
    bool public revertPostOp;

    constructor(IEntryPoint ep, PQAccountV2 a, bytes16 i, bytes32 r) BasePaymaster(ep) {
        account = a;
        newI = i;
        newRoot = r;
    }

    function configure(bool burn, bool rev) external {
        burnPostOp = burn;
        revertPostOp = rev;
    }

    function attack() internal {
        callbacks++;
        (bool ok,) = address(account).call(abi.encodeCall(PQAccountV2.cancelKeyRotation, ()));
        if (ok) succeeded++;
        (ok,) = address(account).call(abi.encodeCall(PQAccountV2.proposeKeyRotation, (newI, newRoot)));
        if (ok) succeeded++;
        (ok,) = address(account).call(abi.encodeCall(PQAccountV2.finalizeKeyRotation, (newRoot)));
        if (ok) succeeded++;
        (ok,) = address(account).call(abi.encodeCall(PQAccountV2.setGasCostCap, (uint48(1_000_000))));
        if (ok) succeeded++;
        (ok,) = address(account).call(abi.encodeCall(PQAccountV2.execute, (address(0xdead), 0, "")));
        if (ok) succeeded++;
        (ok,) = address(account).call(abi.encodeCall(PQAccountV2.withdrawDepositTo, (payable(address(0xdead)), 1)));
        if (ok) succeeded++;
    }

    function _validatePaymasterUserOp(PackedUserOperation calldata, bytes32, uint256)
        internal
        override
        returns (bytes memory context, uint256 validationData)
    {
        attack();
        return (abi.encode(address(account)), 0);
    }

    function _postOp(PostOpMode, bytes calldata, uint256, uint256) internal override {
        attack();
        if (revertPostOp) revert("hostile postOp");
        if (burnPostOp) {
            uint256 x;
            while (gasleft() > 0) {
                x = uint256(keccak256(abi.encode(x)));
            }
        }
    }
}

/// @dev Target that tries to reenter the account's key management when it receives a call or ETH.
contract Reenterer {
    PQAccountV2 public account;
    uint256 public calls;
    uint256 public succeeded;

    constructor(PQAccountV2 a) {
        account = a;
    }

    function _attack() internal {
        calls++;
        (bool ok,) = address(account).call(abi.encodeCall(PQAccountV2.cancelKeyRotation, ()));
        if (ok) succeeded++;
        (ok,) = address(account).call(abi.encodeCall(PQAccountV2.finalizeKeyRotation, (bytes32(uint256(1)))));
        if (ok) succeeded++;
        (ok,) = address(account).call(abi.encodeCall(PQAccountV2.setGasCostCap, (uint48(1_000_000))));
        if (ok) succeeded++;
    }

    fallback() external payable {
        _attack();
    }

    receive() external payable {
        _attack();
    }
}

contract R5AdversarialTest is V2TestBase {
    uint48 internal constant FLOOR = 1_000_000;
    uint48 internal constant ROT = 50_000_000;
    string internal constant AA24 = "AA24 signature error";
    bytes32 internal constant UOPEVENT = keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");

    uint256 internal nextNormal = 0;
    uint256 internal nextPropose = 1008;
    uint256 internal nextCancelOnly = 1016;
    uint256 internal thiefSpent; // wei actually paid by the account for rotation ops in this epoch

    function setUp() public {
        setUpV2();
    }

    // ------------------------------------------------------------ helpers
    function gasOp(string memory dir, uint64 epoch, uint256 q, bytes memory cd, uint256 vgl, uint256 cgl, uint256 pvg, uint256 fee)
        internal
        returns (PackedUserOperation memory o)
    {
        o = buildOp(account.nonceFor(epoch, q), cd);
        o.accountGasLimits = bytes32((vgl << 128) | cgl);
        o.preVerificationGas = pvg;
        o.gasFees = bytes32((fee << 128) | fee);
        o.signature = lmsSignDir(dir, q, ep.getUserOpHash(o));
    }

    function proposeCall(bytes16 I, bytes32 root) internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.proposeKeyRotation, (I, root));
    }

    function cancelCall() internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.cancelKeyRotation, ());
    }

    function finalizeCall(bytes32 root) internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.finalizeKeyRotation, (root));
    }

    function lowerCall() internal view returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.execute, (address(account), 0, abi.encodeCall(PQAccountV2.setGasCostCap, (FLOOR))));
    }

    function pendingRoot() internal view returns (bytes32 r) {
        (, r,) = account.pendingKeyRotation();
    }

    function pendingAfter() internal view returns (uint48 a) {
        (,, a) = account.pendingKeyRotation();
    }

    function funds() internal view returns (uint256) {
        return address(account).balance + ep.balanceOf(address(account));
    }

    /// @dev Submits a bundle and returns (logs, wei paid by the account).
    function bundle(PackedUserOperation[] memory ops) internal returns (Vm.Log[] memory logs, uint256 paid) {
        uint256 before = funds();
        vm.recordLogs();
        vm.prank(beneficiary, beneficiary);
        ep.handleOps(ops, beneficiary);
        logs = vm.getRecordedLogs();
        paid = before - funds();
    }

    function one(PackedUserOperation memory o) internal returns (Vm.Log[] memory logs, uint256 paid) {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = o;
        return bundle(ops);
    }

    function rejectedBundle(PackedUserOperation[] memory ops) internal {
        vm.prank(beneficiary, beneficiary);
        vm.expectRevert(failedOp(AA24));
        ep.handleOps(ops, beneficiary);
    }

    function rejected(PackedUserOperation memory o) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = o;
        rejectedBundle(ops);
    }

    /// @dev The wallet's tight cancel (440k gas) at the given fee.
    function tightCancel(uint256 q, uint256 fee) internal returns (PackedUserOperation memory) {
        return gasOp(KEY_DIR, 0, q, cancelCall(), 320_000, 60_000, 60_000, fee);
    }

    // ------------------------------------------------------------ 1. thief orders
    // Actions: 0 lower cap to floor, 1 propose thief key C, 2 cancel, 3 spam 3 cancels, 4 normal-leaf burn,
    //          5 thief tries a max-fee cancel (over the rotation cap). Every sequence of length 4 over these.
    function doAction(uint256 a) internal {
        if (a == 0) {
            if (nextNormal >= 1008 || account.gasCostCapGwei() == FLOOR) return;
            one(signedOp(nextNormal++, lowerCall()));
        } else if (a == 1) {
            if (nextPropose >= 1016 || pendingRoot() != bytes32(0)) return;
            one(signedOp(nextPropose++, proposeCall(C_I, C_ROOT)));
        } else if (a == 2 || a == 3) {
            uint256 reps = a == 2 ? 1 : 3;
            for (uint256 i = 0; i < reps; i++) {
                if (pendingRoot() == bytes32(0)) {
                    // nothing pending: a cancel must not validate and must not burn a cancel-only leaf
                    if (nextCancelOnly < 1024) rejected(signedOp(nextCancelOnly, cancelCall()));
                    continue;
                }
                if (nextCancelOnly >= 1024) return;
                one(signedOp(nextCancelOnly++, cancelCall()));
            }
        } else if (a == 4) {
            if (nextNormal >= 1008) return;
            // tight limits (420k gas * 2 gwei = 0.00084 QMS) so the burn also fits the 0.001 QMS floor
            one(gasOp(KEY_DIR, 0, nextNormal++, transferCall(recipient, 0), 300_000, 60_000, 60_000, 2 gwei));
        } else if (a == 5) {
            if (pendingRoot() == bytes32(0) || nextCancelOnly >= 1024) return;
            // 440k * 114 gwei = 0.05016 QMS > 0.05: refused, leaf not spent
            rejected(tightCancel(nextCancelOnly, 114 gwei));
        }
    }

    // split into 6 parts (first action fixed) to stay within the test memory limit
    function test_thiefEveryOrder_part0() public { runOrders(0 * 216, 1 * 216); }
    function test_thiefEveryOrder_part1() public { runOrders(1 * 216, 2 * 216); }
    function test_thiefEveryOrder_part2() public { runOrders(2 * 216, 3 * 216); }
    function test_thiefEveryOrder_part3() public { runOrders(3 * 216, 4 * 216); }
    function test_thiefEveryOrder_part4() public { runOrders(4 * 216, 5 * 216); }
    function test_thiefEveryOrder_part5() public { runOrders(5 * 216, 6 * 216); }

    function runOrders(uint256 from, uint256 to) internal {
        uint256 sequences;
        for (uint256 code = from; code < to; code++) {
            uint256 snap = vm.snapshotState();
            nextNormal = 0;
            nextPropose = 1008;
            nextCancelOnly = 1016;
            uint256 c = code;
            for (uint256 i = 0; i < 4; i++) {
                doAction(c % 6);
                c /= 6;
            }
            assertGe(account.rotationGasCostCapGwei(), ROT, "rotation cap fell below 0.05 QMS");
            assertEq(account.VERSION(), "2.4");
            if (pendingRoot() == C_ROOT) {
                // the owner cancels with a tight cancel at 113 gwei on the next cancel-only leaf
                one(tightCancel(nextCancelOnly, 113 gwei));
                assertEq(pendingRoot(), bytes32(0), "owner cancel at 113 gwei blocked");
                // and can then propose its own key at up to 87 gwei with the wallet's propose limits (570k)
                one(gasOp(KEY_DIR, 0, nextPropose, proposeCall(B_I, B_ROOT), 400_000, 100_000, 70_000, 87 gwei));
                assertEq(pendingRoot(), B_ROOT, "owner propose at 87 gwei blocked");
            }
            sequences++;
            vm.revertToState(snap);
        }
        assertEq(sequences, to - from);
    }

    function test_ownerCancelBoundary113Gwei_everyLeafClass() public {
        submit(signedOp(1008, proposeCall(C_I, C_ROOT)));
        submit(signedOp(0, lowerCall()));
        uint256[3] memory leaves = [uint256(1), 1009, 1016];
        for (uint256 i = 0; i < 3; i++) {
            uint256 snap = vm.snapshotState();
            rejected(tightCancel(leaves[i], 114 gwei));
            one(tightCancel(leaves[i], 113 gwei));
            assertEq(pendingRoot(), bytes32(0));
            vm.revertToState(snap);
        }
    }

    function test_raisedNormalCapAbove0_05StillAppliesToRotation() public {
        vm.prank(address(account));
        account.setGasCostCap(100_000_000); // 0.1 QMS, delayed
        vm.warp(block.timestamp + 48 hours);
        assertEq(account.rotationGasCostCapGwei(), 100_000_000);
        // 440k * 200 gwei = 0.088 QMS > 0.05 but under the raised 0.1
        submit(signedOp(1008, proposeCall(C_I, C_ROOT)));
        one(tightCancel(1016, 200 gwei));
        assertEq(pendingRoot(), bytes32(0));
    }

    // ------------------------------------------------------------ 2. execute() wrapping key management
    function wrapped(bytes memory inner) internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.execute, (address(0), 0, inner));
    }

    function test_executeWrappingKeyManagementCannotUseRotationCap() public {
        submit(signedOp(0, lowerCall()));
        assertEq(account.gasCostCapGwei(), FLOOR);
        // cost 0.0017 QMS (defaults) > floor 0.001: refused for every wrapper, even though it is under 0.05
        for (uint256 k = 0; k < 3; k++) {
            bytes memory inner = k == 0 ? proposeCall(C_I, C_ROOT) : (k == 1 ? cancelCall() : finalizeCall(C_ROOT));
            PackedUserOperation memory o = buildOp(account.nonceFor(0, 10 + k), abi.encodeCall(PQAccountV2.execute, (address(account), 0, inner)));
            o.signature = lmsSignDir(KEY_DIR, 10 + k, ep.getUserOpHash(o));
            rejected(o);
            address[] memory d = new address[](1);
            uint256[] memory v = new uint256[](1);
            bytes[] memory b = new bytes[](1);
            d[0] = address(account);
            b[0] = inner;
            PackedUserOperation memory ob = buildOp(account.nonceFor(0, 20 + k), abi.encodeCall(PQAccountV2.executeBatch, (d, v, b)));
            ob.signature = lmsSignDir(KEY_DIR, 20 + k, ep.getUserOpHash(ob));
            rejected(ob);
        }
        // trailing bytes after a real cancel selector do not make a rotation op either
        PackedUserOperation memory tb = buildOp(account.nonceFor(0, 30), abi.encodePacked(cancelCall(), uint8(0)));
        tb.signature = lmsSignDir(KEY_DIR, 30, ep.getUserOpHash(tb));
        rejected(tb);
        assertEq(account.leavesUsed(), 1, "refused ops spent leaves");
    }

    function test_executeWrappingKeyManagementDoesNotRotate() public {
        submit(signedOp(1008, proposeCall(C_I, C_ROOT)));
        // a wrapped cancel is an ordinary call: cancelKeyRotation is onlyEntryPoint, so it reverts in execution
        PackedUserOperation memory o = signedOp(1, abi.encodeCall(PQAccountV2.execute, (address(account), 0, cancelCall())));
        (Vm.Log[] memory logs,) = one(o);
        assertFalse(execOk(logs, 0), "wrapped cancel executed");
        assertEq(pendingRoot(), C_ROOT, "wrapped cancel cleared the proposal");
        // a wrapped propose cannot record a proposal
        one(signedOp(1016, cancelCall()));
        PackedUserOperation memory p = signedOp(2, abi.encodeCall(PQAccountV2.execute, (address(account), 0, proposeCall(B_I, B_ROOT))));
        (logs,) = one(p);
        assertFalse(execOk(logs, 0));
        assertEq(pendingRoot(), bytes32(0), "wrapped propose recorded a proposal");
        // a wrapped finalize cannot activate the pending key
        submit(signedOp(1009, proposeCall(B_I, B_ROOT)));
        vm.warp(block.timestamp + 48 hours + 1);
        PackedUserOperation memory f = signedOp(3, abi.encodeCall(PQAccountV2.execute, (address(account), 0, finalizeCall(B_ROOT))));
        (logs,) = one(f);
        assertFalse(execOk(logs, 0));
        assertEq(account.keyEpoch(), 0, "wrapped finalize rotated the key");
    }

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

    // ------------------------------------------------------------ 3. rotation fee drain per epoch
    /// @dev Worst case for the thief: lower the cap, then for each of the 8 proposals run a bundle of
    ///      [N finalize attempts by the pending key, cancel by the current key] at the highest fee that fits 0.05 QMS,
    ///      so every finalize is validated and then reverts in execution (N-01). Before the fix each reverted
    ///      finalize was still paid by the account, up to 1024 per proposal.
    function test_rotationOpsCannotDrainMoreThan0_8QMSPerEpoch() public {
        one(signedOp(nextNormal++, lowerCall()));
        uint256 epochPaid;
        uint256 finalizeAttempts = 6;
        for (uint256 p = 0; p < 8; p++) {
            (, uint256 paidP) = one(gasOp(KEY_DIR, 0, nextPropose++, proposeCall(C_I, C_ROOT), 400_000, 100_000, 70_000, 87 gwei));
            epochPaid += paidP;
            vm.warp(block.timestamp + 48 hours + 1);
            PackedUserOperation[] memory ops = new PackedUserOperation[](finalizeAttempts + 1);
            for (uint256 j = 0; j < finalizeAttempts; j++) {
                // 370k * 135 gwei = 0.04995 QMS
                ops[j] = gasOp(KEY_C, 1, p * finalizeAttempts + j, finalizeCall(C_ROOT), 250_000, 60_000, 60_000, 135 gwei);
            }
            ops[finalizeAttempts] = tightCancel(nextCancelOnly++, 113 gwei);
            if (p == 0) {
                // the bundle with several finalize attempts is refused as a whole: nothing is paid
                uint256 before = funds();
                vm.prank(beneficiary, beneficiary);
                vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 1, AA24));
                ep.handleOps(ops, beneficiary);
                assertEq(funds(), before);
            }
            // the thief drops all but one finalize attempt
            PackedUserOperation[] memory ops2 = new PackedUserOperation[](2);
            ops2[0] = ops[0];
            ops2[1] = ops[finalizeAttempts];
            (Vm.Log[] memory logs, uint256 paid) = bundle(ops2);
            assertFalse(execOk(logs, 0), "finalize not defeated by cancel");
            epochPaid += paid;
            assertEq(pendingRoot(), bytes32(0));
        }
        emit log_named_decimal_uint("rotation fees paid in epoch (QMS)", epochPaid, 18);
        assertLe(epochPaid, 0.8 ether, "rotation ops drained more than 0.8 QMS in one epoch");
        assertEq(account.keyEpoch(), 0);
        assertEq(nextPropose, 1016);
    }

    /// @dev Rotation ops that declare more than a per-field ceiling are rejected, even when their cost fits the
    ///      0.05 QMS rotation cap, and even when sponsored by a paymaster. The ceilings themselves are accepted.
    function test_rotationDrainWithInflatedPreVerificationGas() public {
        one(signedOp(nextNormal++, lowerCall()));
        // inflated PVG (was the drain vector: PVG is charged in full)
        rejected(gasOp(KEY_DIR, 0, 1008, proposeCall(C_I, C_ROOT), 300_000, 60_000, 210_000, 50 gwei));
        rejected(gasOp(KEY_DIR, 0, 1008, proposeCall(C_I, C_ROOT), 300_000, 60_000, 150_001, 1 gwei));
        // inflated verification or call limits
        rejected(gasOp(KEY_DIR, 0, 1008, proposeCall(C_I, C_ROOT), 600_001, 60_000, 70_000, 1 gwei));
        rejected(gasOp(KEY_DIR, 0, 1008, proposeCall(C_I, C_ROOT), 300_000, 200_001, 70_000, 1 gwei));
        assertEq(pendingRoot(), bytes32(0));
        assertEq(account.leavesUsed(), 1, "rejected rotation ops spent leaves");
        // exactly at the ceilings, at 1 gwei, a propose validates and lands
        one(gasOp(KEY_DIR, 0, 1008, proposeCall(C_I, C_ROOT), 600_000, 200_000, 150_000, 1 gwei));
        assertEq(pendingRoot(), C_ROOT);
        // cancel: inflated PVG rejected, ceiling values accepted
        rejected(gasOp(KEY_DIR, 0, 1016, cancelCall(), 300_000, 40_000, 150_001, 1 gwei));
        rejected(gasOp(KEY_DIR, 0, 1016, cancelCall(), 600_001, 40_000, 60_000, 1 gwei));
        one(gasOp(KEY_DIR, 0, 1016, cancelCall(), 600_000, 200_000, 150_000, 1 gwei));
        assertEq(pendingRoot(), bytes32(0));
        // finalize by the pending key: same ceilings
        one(gasOp(KEY_DIR, 0, 1009, proposeCall(B_I, B_ROOT), 400_000, 100_000, 70_000, 1 gwei));
        vm.warp(block.timestamp + 48 hours + 1);
        rejected(gasOp(KEY_B, 1, 0, finalizeCall(B_ROOT), 300_000, 60_000, 150_001, 1 gwei));
        rejected(gasOp(KEY_B, 1, 0, finalizeCall(B_ROOT), 300_000, 200_001, 70_000, 1 gwei));
        // sponsored by a paymaster the ceilings still apply
        HostilePaymaster pm = fundedHostile();
        rejected(withPaymaster(gasOp(KEY_B, 1, 0, finalizeCall(B_ROOT), 300_000, 60_000, 150_001, 1 gwei), address(pm), 0, KEY_B));
        one(gasOp(KEY_B, 1, 0, finalizeCall(B_ROOT), 600_000, 200_000, 150_000, 1 gwei));
        assertEq(account.keyEpoch(), 1);
        // ordinary ops are not subject to the ceilings
        assertEq(account.ROTATION_MAX_VERIFICATION_GAS(), 600_000);
        assertEq(account.ROTATION_MAX_CALL_GAS(), 200_000);
        assertEq(account.ROTATION_MAX_PRE_VERIFICATION_GAS(), 150_000);
    }

    function test_ordinaryOpsIgnoreRotationCeilings() public {
        // default cap 0.01 QMS: an ordinary send with limits far above the rotation ceilings at a tiny fee
        one(gasOp(KEY_DIR, 0, 1, transferCall(recipient, 1), 2_000_000, 1_000_000, 500_000, 1));
        assertEq(recipient.balance, 1);
    }

    function feeFor(uint256 v, uint256 c, uint256 pvg) internal pure returns (uint256) {
        return (uint256(ROT) * 1 gwei) / (v + c + pvg);
    }

    /// @dev Worst case for the fee drain with the ceilings. The thief lowers the cap and, for each of the 8 proposals,
    ///      sends a propose, then a bundle [finalize by the pending key, cancel] so the finalize is included, reverts
    ///      and is still paid. Every rotation op declares PVG 150k (the ceiling; PVG is paid in full) and the
    ///      verification/call limits found by a scan to maximize what the account pays, at the highest fee at which the
    ///      declared cost still fits the 0.05 QMS rotation cap. The verification limits keep headroom above the
    ///      measured validation gas on both forge 1.7.1 and 1.10.0 (1.10.0 measures up to ~12k more per op, so the
    ///      earlier 264k/235k limits hit AA26 there); the fee is recomputed so each op still declares 0.05 QMS.
    function test_worstCaseRotationDrainWithCeilings() public {
        one(signedOp(nextNormal++, lowerCall()));
        uint256 epochPaid;
        for (uint256 p = 0; p < 8; p++) {
            (, uint256 paidP) = one(gasOp(KEY_DIR, 0, nextPropose++, proposeCall(C_I, C_ROOT), 280_000, 8_000, 150_000, feeFor(280_000, 8_000, 150_000)));
            epochPaid += paidP;
            vm.warp(block.timestamp + 48 hours + 1);
            PackedUserOperation[] memory ops2 = new PackedUserOperation[](2);
            ops2[0] = gasOp(KEY_C, 1, p, finalizeCall(C_ROOT), 250_000, 12_000, 150_000, feeFor(250_000, 12_000, 150_000));
            ops2[1] = gasOp(KEY_DIR, 0, nextCancelOnly++, cancelCall(), 250_000, 12_000, 150_000, feeFor(250_000, 12_000, 150_000));
            uint256 before = funds();
            vm.recordLogs();
            vm.prank(beneficiary, beneficiary);
            ep.handleOps(ops2, beneficiary);
            Vm.Log[] memory logs = vm.getRecordedLogs();
            assertFalse(execOk(logs, 0), "finalize not defeated by cancel");
            epochPaid += before - funds();
            assertEq(pendingRoot(), bytes32(0));
        }
        emit log_named_decimal_uint("worst-case rotation fees paid in epoch (QMS)", epochPaid, 18);
        assertLe(epochPaid, 24 * uint256(ROT) * 1 gwei, "above 24 x 0.05 QMS");
        assertEq(account.keyEpoch(), 0);
    }

    function test_singleFinalizePerProposal_retryNeedsNewProposal() public {
        submit(signedOp(1008, proposeCall(B_I, B_ROOT)));
        vm.warp(block.timestamp + 48 hours + 1);
        // finalize included but reverted (out of execution gas): proposal still pending
        PackedUserOperation memory f0 = gasOp(KEY_B, 1, 0, finalizeCall(B_ROOT), 450_000, 100, 100_000, 1 gwei);
        (Vm.Log[] memory logs,) = one(f0);
        assertFalse(execOk(logs, 0));
        assertEq(account.keyEpoch(), 0);
        assertTrue(pendingRoot() == B_ROOT && pendingAfter() != 0, "proposal lost");
        assertTrue(account.finalizeTried(), "C-09: a failed included finalize must be visible");
        // a second finalize of the same proposal is refused now
        rejected(signedOpDir(KEY_B, 1, 1, finalizeCall(B_ROOT)));
        // the owner cancels and proposes again: the new proposal gets a fresh finalize
        submit(signedOp(1016, cancelCall()));
        submit(signedOp(1009, proposeCall(B_I, B_ROOT)));
        vm.warp(block.timestamp + 48 hours + 1);
        submit(signedOpDir(KEY_B, 1, 2, finalizeCall(B_ROOT)));
        assertEq(account.keyEpoch(), 1);
        assertEq(account.lmsRoot(), B_ROOT);
    }

    function test_notYetDueFinalizeDoesNotUseUpTheFinalize() public {
        submit(signedOp(1008, proposeCall(B_I, B_ROOT)));
        PackedUserOperation memory f = signedOpDir(KEY_B, 1, 0, finalizeCall(B_ROOT));
        vm.expectRevert(failedOp("AA22 expired or not due"));
        submit(f);
        vm.warp(block.timestamp + 48 hours);
        submit(f);
        assertEq(account.keyEpoch(), 1);
    }

    // ------------------------------------------------------------ 4. paymaster path
    function withPaymaster(PackedUserOperation memory o, address pm, uint256 q, string memory dir)
        internal
        returns (PackedUserOperation memory)
    {
        o.paymasterAndData = abi.encodePacked(pm, bytes16(uint128(300_000)), bytes16(uint128(300_000)));
        o.signature = lmsSignDir(dir, q, ep.getUserOpHash(o));
        return o;
    }

    function fundedHostile() internal returns (HostilePaymaster pm) {
        pm = new HostilePaymaster(IEntryPoint(address(ep)), account, B_I, B_ROOT);
        vm.deal(address(this), 5 ether);
        ep.depositTo{value: 2 ether}(address(pm));
        pm.addStake{value: 1 ether}(1);
    }

    function test_hostilePaymasterCannotReenterKeyManagement() public {
        HostilePaymaster pm = fundedHostile();
        submit(signedOp(1008, proposeCall(C_I, C_ROOT)));
        Reenterer re = new Reenterer(account);
        // sponsored cancel whose execution also calls a reentering target
        PackedUserOperation memory c = withPaymaster(buildOp(account.nonceFor(0, 4), abi.encodeCall(PQAccountV2.execute, (address(re), 1, ""))), address(pm), 4, KEY_DIR);
        // that is not a cancel at all; send the real cancel separately, sponsored, at a huge fee
        (Vm.Log[] memory logs,) = one(c);
        assertTrue(execOk(logs, 0));
        assertEq(re.calls(), 1);
        assertEq(re.succeeded(), 0, "reentering target reached key management");
        PackedUserOperation memory k = buildOp(account.nonceFor(0, 1017), cancelCall());
        k.gasFees = bytes32((uint256(500 gwei) << 128) | uint256(500 gwei));
        k = withPaymaster(k, address(pm), 1017, KEY_DIR);
        one(k);
        assertEq(pendingRoot(), bytes32(0), "sponsored cancel did not land");
        assertGt(pm.callbacks(), 1, "paymaster callbacks not exercised");
        assertEq(pm.succeeded(), 0, "hostile paymaster reached key management");
        assertEq(account.gasCostCapGwei(), 10_000_000, "hostile paymaster changed the cap");
        assertEq(account.keyEpoch(), 0);
    }

    function test_hostilePaymasterPostOpGriefingCannotBlockLaterCancel() public {
        HostilePaymaster pm = fundedHostile();
        submit(signedOp(1008, proposeCall(C_I, C_ROOT)));
        // postOp reverts: the sponsored op fails as a whole
        pm.configure(false, true);
        PackedUserOperation memory g = withPaymaster(buildOp(account.nonceFor(0, 1), transferCall(recipient, 0)), address(pm), 1, KEY_DIR);
        vm.prank(beneficiary, beneficiary);
        try ep.handleOps(toArr(g), beneficiary) {} catch {}
        assertEq(pendingRoot(), C_ROOT, "proposal changed by griefing paymaster");
        // postOp burns its gas
        pm.configure(true, false);
        PackedUserOperation memory g2 = withPaymaster(buildOp(account.nonceFor(0, 2), transferCall(recipient, 0)), address(pm), 2, KEY_DIR);
        vm.prank(beneficiary, beneficiary);
        try ep.handleOps(toArr(g2), beneficiary) {} catch {}
        assertEq(pendingRoot(), C_ROOT);
        // the owner cancels without any paymaster, at 113 gwei, after the thief lowered the cap
        submit(signedOp(3, lowerCall()));
        one(tightCancel(1016, 113 gwei));
        assertEq(pendingRoot(), bytes32(0), "owner cancel blocked after paymaster griefing");
        assertEq(pm.succeeded(), 0);
    }

    function toArr(PackedUserOperation memory o) internal pure returns (PackedUserOperation[] memory a) {
        a = new PackedUserOperation[](1);
        a[0] = o;
    }

    function test_paymasterCannotMakeRotationOpsFree_zeroFeeStillRejected() public {
        HostilePaymaster pm = fundedHostile();
        PackedUserOperation memory p = buildOp(account.nonceFor(0, 1008), proposeCall(C_I, C_ROOT));
        p.gasFees = bytes32(0);
        p = withPaymaster(p, address(pm), 1008, KEY_DIR);
        rejected(p);
    }
}

/// @dev Invariant for the documented rotation-fee bound (1.2 QMS per epoch = 24 rotation ops x 0.05 QMS).
///      The handler is the account's EntryPoint. A thief holding the key lowers the cap, proposes, cancels and sends
///      finalizes, with random gas fields (including fields above the ceilings and inflated PVG) and random fees.
///      Every accepted rotation op is charged its declared maximum cost, (verification + call + PVG) x maxFee, which
///      is at least what the account can pay for it. Finalizes are counted, and one epoch ends when a finalize lands.
contract R5BoundHandler is Test {
    uint256 public constant ROT_WEI = 0.05 ether;
    PQAccountV2 public account;
    bytes16 internal newI;
    bytes32 internal newRoot;
    bytes32[2] internal hashes;
    mapping(bytes32 => bytes) internal sigs;

    uint256 public declaredEpoch;
    uint256 public maxDeclaredEpoch;
    uint256 public rotOpsEpoch;
    uint256 public maxRotOpsEpoch;
    uint256 public accepted;
    uint256 public violations;
    string public lastViolation;
    mapping(uint256 => bool) internal usedLeaf;

    constructor(bytes16 I, bytes32 root, bytes16 nI, bytes32 nRoot, bytes32[2] memory h) {
        account = new PQAccountV2(IEntryPoint(address(this)), I, root, 1 ether);
        (newI, newRoot, hashes) = (nI, nRoot, h);
    }

    function setSig(uint256 epochTag, uint256 q, uint256 hi, bytes calldata sig) external {
        sigs[keccak256(abi.encode(epochTag, q, hi))] = sig;
    }

    function violate(string memory why) internal {
        violations++;
        lastViolation = why;
    }

    function field(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        return lo + (x % (hi - lo + 1));
    }

    function mk(uint64 epoch, uint256 q, uint256 tag, bytes memory cd, uint256 v, uint256 c, uint256 pvg, uint256 fee, uint256 hi)
        internal
        view
        returns (PackedUserOperation memory o)
    {
        o.sender = address(account);
        o.nonce = account.nonceFor(epoch, q);
        o.callData = cd;
        o.accountGasLimits = bytes32((v << 128) | c);
        o.preVerificationGas = pvg;
        o.gasFees = bytes32((fee << 128) | fee);
        o.signature = sigs[keccak256(abi.encode(tag, q, hi))];
    }

    function note(uint256 v, uint256 c, uint256 pvg, uint256 fee) internal {
        if (v > 600_000 || c > 200_000 || pvg > 150_000) violate("rotation op above a per-field ceiling validated");
        uint256 declared = (v + c + pvg) * fee;
        if (declared > ROT_WEI) violate("rotation op with declared cost above 0.05 QMS validated");
        declaredEpoch += declared;
        rotOpsEpoch++;
        accepted++;
        if (declaredEpoch > maxDeclaredEpoch) maxDeclaredEpoch = declaredEpoch;
        if (rotOpsEpoch > maxRotOpsEpoch) maxRotOpsEpoch = rotOpsEpoch;
        if (declaredEpoch > 24 * ROT_WEI) violate("declared rotation cost in one epoch above 1.2 QMS");
        if (rotOpsEpoch > 24) violate("more than 24 rotation ops in one epoch");
    }

    function lowerCap(uint256 x) external {
        vm.prank(address(account));
        account.setGasCostCap(uint48(field(x, 1_000_000, 10_000_000)));
    }

    function propose(uint256 leafSel, uint256 v, uint256 c, uint256 pvg, uint256 feeSel, uint256 hi) external {
        uint256 q = 1008 + (leafSel % 8);
        if (usedLeaf[q]) return;
        v = field(v, 250_000, 700_000);
        c = field(c, 8_000, 250_000);
        pvg = field(pvg, 40_000, 220_000);
        uint256 fee = field(feeSel, 1 gwei, 200 gwei);
        hi %= 2;
        PackedUserOperation memory o = mk(account.keyEpoch(), q, 0, abi.encodeCall(PQAccountV2.proposeKeyRotation, (newI, newRoot)), v, c, pvg, fee, hi);
        uint256 vd = account.validateUserOp(o, hashes[hi], 0);
        if (vd != 0) return;
        usedLeaf[q] = true;
        note(v, c, pvg, fee);
        account.proposeKeyRotation(newI, newRoot);
    }

    function cancel(uint256 leafSel, uint256 v, uint256 c, uint256 pvg, uint256 feeSel, uint256 hi) external {
        uint256 q = leafSel % 4 == 0 ? 1016 + (leafSel % 8) : leafSel % 1008;
        if (usedLeaf[q]) return;
        v = field(v, 220_000, 700_000);
        c = field(c, 8_000, 250_000);
        pvg = field(pvg, 40_000, 220_000);
        uint256 fee = field(feeSel, 1 gwei, 200 gwei);
        hi %= 2;
        PackedUserOperation memory o = mk(account.keyEpoch(), q, 0, abi.encodeCall(PQAccountV2.cancelKeyRotation, ()), v, c, pvg, fee, hi);
        uint256 vd = account.validateUserOp(o, hashes[hi], 0);
        if (vd != 0) return;
        usedLeaf[q] = true;
        note(v, c, pvg, fee);
    }

    /// @dev The pending key's finalize. Validation only; if it passes, the handler completes it (lands) or, when
    ///      revertIt is set, models a cancel in the same bundle that makes it revert: the finalize is still charged.
    function finalize(uint256 q, uint256 v, uint256 c, uint256 pvg, uint256 feeSel, uint256 hi, bool revertIt, bool warp) external {
        (,, uint48 after_) = account.pendingKeyRotation();
        if (after_ == 0) return;
        warp;
        if (block.timestamp < after_) vm.warp(uint256(after_));
        q %= 8;
        if (usedLeaf[2048 + q]) return;
        v = field(v, 200_000, 700_000);
        c = field(c, 8_000, 250_000);
        pvg = field(pvg, 40_000, 220_000);
        uint256 fee = field(feeSel, 1 gwei, 200 gwei);
        hi %= 2;
        PackedUserOperation memory o = mk(account.keyEpoch() + 1, q, 1, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (newRoot)), v, c, pvg, fee, hi);
        uint256 vd = account.validateUserOp(o, hashes[hi], 0);
        if (vd == 1) return;
        usedLeaf[2048 + q] = true;
        note(v, c, pvg, fee);
        if (revertIt) return;
        account.finalizeKeyRotation(newRoot);
        declaredEpoch = 0;
        rotOpsEpoch = 0;
        for (uint256 i = 0; i < 1024; i++) {
            usedLeaf[i] = false;
            usedLeaf[2048 + i] = false;
        }
    }
}

contract R5BoundInvariantTest is V2TestBase {
    R5BoundHandler handler;

    function setUp() public {
        vm.warp(T0);
        bytes32[2] memory h = [keccak256("r5 bound 0"), keccak256("r5 bound 1")];
        handler = new R5BoundHandler(TEST_I, TEST_ROOT, B_I, B_ROOT, h);
        uint256[19] memory leaves;
        for (uint256 k = 0; k < 3; k++) leaves[k] = k;
        for (uint256 k = 0; k < 16; k++) leaves[3 + k] = 1008 + k;
        for (uint256 li = 0; li < 19; li++) {
            for (uint256 hi = 0; hi < 2; hi++) handler.setSig(0, leaves[li], hi, lmsSignDir(KEY_DIR, leaves[li], h[hi]));
        }
        for (uint256 q = 0; q < 8; q++) {
            for (uint256 hi = 0; hi < 2; hi++) handler.setSig(1, q, hi, lmsSignDir(KEY_B, q, h[hi]));
        }
        bytes4[] memory selectors = new bytes4[](5);
        selectors[0] = R5BoundHandler.lowerCap.selector;
        selectors[1] = R5BoundHandler.propose.selector;
        selectors[2] = R5BoundHandler.cancel.selector;
        selectors[3] = R5BoundHandler.finalize.selector;
        selectors[4] = R5BoundHandler.finalize.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// @dev A run whose random calls never landed a rotation op gets one valid proposal (wallet limits, 1 gwei), so
    ///      the ghost counter accepted is always checked against a campaign in which a rotation op was accepted.
    function afterInvariant() external {
        if (handler.accepted() == 0) handler.propose(0, 0, 0, 0, 0, 0);
        assertGt(handler.accepted(), 0, "no rotation op was accepted: invariant is vacuous");
    }

    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 40
    function invariant_rotationFeesPerEpochWithinDocumentedBound() public view {
        assertEq(handler.violations(), 0, handler.lastViolation());
        assertLe(handler.maxDeclaredEpoch(), 24 * 0.05 ether, "declared rotation cost in one epoch above 1.2 QMS");
        assertLe(handler.maxRotOpsEpoch(), 24, "more than 24 rotation ops in one epoch");

    }
}
