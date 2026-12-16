// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

// Regression for Bug Hunter's QMS-01 recheck (R-01, R-02), ported from pocs/contracts/Qms01Recheck.poc.t.sol.
// test_2 and test_4 were exploits on f551340 and now assert the attack is blocked; the others document behaviour.
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {TestPaymasterAcceptAll} from "account-abstraction/test/TestPaymasterAcceptAll.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

contract Qms01RecheckRegressionTest is V2TestBase {
    bytes4 internal constant OLD_EMERGENCY = bytes4(keccak256("rotateKeyEmergency(bytes16,bytes32)"));
    address payable internal thief = payable(makeAddr("thief"));

    function setUp() public {
        setUpV2();
    }

    function op(string memory dir, uint64 epoch, uint256 q, bytes memory callData, uint256 maxFee, bytes memory pm)
        internal
        returns (PackedUserOperation memory o)
    {
        o = buildOp(account.nonceFor(epoch, q), callData);
        o.gasFees = bytes32((maxFee << 128) | maxFee);
        o.paymasterAndData = pm;
        o.signature = lmsSignDir(dir, q, ep.getUserOpHash(o));
    }

    function submitAs(address who, PackedUserOperation memory o) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = o;
        vm.prank(who, who);
        ep.handleOps(ops, payable(who));
    }

    function rejected(PackedUserOperation memory o) internal {
        rejectedWith(o, "AA24 signature error");
    }

    function rejectedWith(PackedUserOperation memory o, string memory reason) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = o;
        vm.prank(thief, thief);
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, reason));
        ep.handleOps(ops, thief);
    }

    function proposeC() internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT));
    }

    function cancelCall() internal pure returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.cancelKeyRotation, ());
    }

    function noop() internal view returns (bytes memory) {
        return abi.encodeCall(PQAccountV2.execute, (thief, 0, ""));
    }

    // ---- 1. the original PoC, adapted: expect it to fail for the thief now ----
    function test_1_originalTakeoverBlocked() public {
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        rejected(op(KEY_DIR, 0, 0, noop(), 0, ""));
        assertEq(account.leavesUsed(), 1, "zero-fee burn not counted");
        setLeavesUsed(account, 896);
        // old emergency path: validation passes on a normal leaf, the call reverts (no such function), nothing changes
        rejected(op(KEY_DIR, 0, 1009, abi.encodeWithSelector(OLD_EMERGENCY, C_I, C_ROOT), 2 gwei, "")); // reserved leaf
        submit(op(KEY_DIR, 0, 7, abi.encodeWithSelector(OLD_EMERGENCY, C_I, C_ROOT), 2 gwei, "")); // normal leaf: call reverts
        assertEq(account.lmsRoot(), TEST_ROOT, "thief key not active");
        (, bytes32 pend,) = account.pendingKeyRotation();
        assertEq(pend, B_ROOT, "owner rotation still pending");
        emit log("original QMS-01 takeover blocked");
    }

    // ---- 2. R-02: paymaster-sponsored zero-fee burns are rejected ----
    function test_2_paymasterSponsoredZeroFeeBurnRejected() public {
        TestPaymasterAcceptAll pm = new TestPaymasterAcceptAll(ep);
        vm.deal(address(this), 1 ether);
        ep.depositTo{value: 1 ether}(address(pm));
        bytes memory pmd = abi.encodePacked(address(pm), bytes16(uint128(100_000)), bytes16(uint128(100_000)));
        for (uint256 i = 0; i < 3; ++i) rejected(op(KEY_DIR, 0, i, noop(), 0, pmd));
        rejected(op(KEY_DIR, 0, 1016, abi.encodeCall(PQAccountV2.cancelKeyRotation, ()), 0, pmd));
        assertEq(account.leavesUsed(), 0, "no leaf spent");
        // a sponsored op with a real fee still works
        submitAs(thief, op(KEY_DIR, 0, 0, noop(), 1 gwei, pmd));
        assertEq(account.leavesUsed(), 1);
    }

    // ---- 3. tiny nonzero fee burn without a paymaster ----
    function test_3_tinyFeeBurn() public {
        uint256 bal = address(account).balance;
        PackedUserOperation[] memory ops = new PackedUserOperation[](8);
        for (uint256 i = 0; i < 8; ++i) ops[i] = op(KEY_DIR, 0, i, noop(), 1, "");
        vm.prank(thief, thief);
        ep.handleOps(ops, thief);
        emit log_named_uint("leavesUsed after 8 ops at maxFeePerGas = 1 wei", account.leavesUsed());
        emit log_named_uint("account cost for 8 burns (wei)", bal - address(account).balance);
        assertEq(account.leavesUsed(), 8);
    }

    // ---- 4. R-01: the thief proposes its key and spends everything it can; the owner can still cancel ----
    function test_4_thiefCannotExhaustOwnersCancel() public {
        // thief proposes its key C (ops go to a neutral bundler so the thief's balance shows only stolen value)
        submit(op(KEY_DIR, 0, 1008, proposeC(), 2 gwei, ""));
        // burning reserved leaves no longer works: a proposal while one is pending, or anything but a cancel on a
        // cancel-only leaf, fails validation and leaves the leaf unspent
        for (uint256 q = 1009; q < 1016; ++q) rejected(op(KEY_DIR, 0, q, proposeC(), 2 gwei, ""));
        for (uint256 q = 1016; q < 1024; ++q) rejected(op(KEY_DIR, 0, q, noop(), 2 gwei, ""));
        for (uint256 q = 1016; q < 1024; ++q) rejected(op(KEY_DIR, 0, q, proposeC(), 2 gwei, ""));
        // normal leaves: a few real burns, the rest modelled (they cannot reach the reserve either way)
        for (uint256 q = 0; q < 3; ++q) submit(op(KEY_DIR, 0, q, noop(), 2 gwei, ""));
        setLeavesUsed(account, 1008);
        assertEq(account.leavesUsed(), 1008);

        // the thief's best use of the reserve: cancel its own proposal on a cancel-only leaf and propose again,
        // until the propose leaves run out (8 proposals, 7 cancels)
        for (uint256 i = 1; i < 8; ++i) {
            submit(op(KEY_DIR, 0, 1015 + i, cancelCall(), 2 gwei, ""));
            submit(op(KEY_DIR, 0, 1008 + i, proposeC(), 2 gwei, ""));
        }
        (, bytes32 pend,) = account.pendingKeyRotation();
        assertEq(pend, C_ROOT, "thief proposal pending");

        // one cancel-only leaf is left, and the owner uses it
        submit(op(KEY_DIR, 0, 1023, cancelCall(), 2 gwei, ""));
        (, pend,) = account.pendingKeyRotation();
        assertEq(pend, bytes32(0), "owner cancelled the thief's key");

        // every propose leaf is spent, so the thief cannot propose again
        rejectedWith(op(KEY_DIR, 0, 1015, proposeC(), 2 gwei, ""), "AA25 invalid account nonce");

        vm.warp(block.timestamp + 48 hours + 1);
        rejected(op(KEY_C, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (C_ROOT)), 2 gwei, ""));
        assertEq(account.lmsRoot(), TEST_ROOT, "thief key never active");
        assertEq(account.keyEpoch(), 0);
        assertEq(thief.balance, 0, "nothing reached the thief");
        emit log_named_uint("leavesUsed", account.leavesUsed());
    }

    // ---- 5. propose/cancel loop: thief cancels every owner proposal and proposes its own; race on
    //         finalize; owner must win the last move ----
    function test_5_proposeCancelLoopAndRace() public {
        // owner proposes B
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        // thief cancels and proposes C
        submitAs(thief, signedOp(1009, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        submitAs(thief, signedOp(1010, abi.encodeCall(PQAccountV2.proposeKeyRotation, (C_I, C_ROOT))));
        // owner cancels and proposes B again
        submit(signedOp(1011, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        submit(signedOp(1012, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 48 hours);
        // thief cannot finalize C (not pending)
        rejected(signedOpDir(KEY_C, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (C_ROOT))));
        // thief can still cancel B right before the owner finalizes (same key)
        submitAs(thief, signedOp(1013, abi.encodeCall(PQAccountV2.cancelKeyRotation, ())));
        rejected(signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        assertEq(account.keyEpoch(), 0);
        emit log("loop works as documented: whoever lands the last cancel/propose wins; the race is not bounded by the contract");
    }

    // ---- 6. thief exhausts the normal leaves; owner still rotates through reserved leaves ----
    function test_6_normalLeavesExhaustedOwnerStillRotates() public {
        setLeavesUsed(account, 1007);
        submit(signedOp(1008, abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT))));
        vm.warp(block.timestamp + 48 hours);
        submit(signedOpDir(KEY_B, 1, 0, abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT))));
        assertEq(account.lmsRoot(), B_ROOT);
    }

    // ---- 7. gas-cap edges ----
    function test_7_gasCapEdges() public {
        // maxFee = 1 wei passes the zero check; huge gas limits are fine because cost = limits * 1 wei is tiny
        PackedUserOperation memory o = op(KEY_DIR, 0, 0, noop(), 1, "");
        o.accountGasLimits = bytes32((uint256(450_000) << 128) | uint256(30_000_000));
        o.signature = lmsSignDir(KEY_DIR, 0, ep.getUserOpHash(o));
        submit(o);
        // above the cap without a pending raise: rejected
        PackedUserOperation memory big = op(KEY_DIR, 0, 1, noop(), 100 gwei, ""); // ~0.085 ETH max cost > 0.01 cap
        rejected(big);
        // paymaster path skips the cap entirely (documented "without a paymaster")
        TestPaymasterAcceptAll pm = new TestPaymasterAcceptAll(ep);
        vm.deal(address(this), 1 ether);
        ep.depositTo{value: 1 ether}(address(pm));
        bytes memory pmd = abi.encodePacked(address(pm), bytes16(uint128(100_000)), bytes16(uint128(100_000)));
        submit(op(KEY_DIR, 0, 2, noop(), 100 gwei, pmd));
        emit log_named_uint("leavesUsed", account.leavesUsed());
    }
}
