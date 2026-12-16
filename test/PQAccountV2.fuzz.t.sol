// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

contract PQAccountV2FuzzTest is V2TestBase {
    bytes32 internal constant HF = keccak256("pqv2 fuzz A");
    bytes32 internal constant HB = keccak256("pqv2 fuzz B");
    bytes32 internal constant HP = keccak256("pqv2 fuzz propose");
    bytes internal sigA9;
    bytes internal sigB0;
    bytes internal sigP;

    function setUp() public {
        setUpV2();
        sigA9 = lmsSign(9, HF);
        sigB0 = lmsSignDir(KEY_B, 0, HB);
        sigP = lmsSign(1008, HP);
    }

    function opWith(uint256 nonce, bytes memory sig) internal view returns (PackedUserOperation memory op) {
        op = buildOp(nonce, transferCall(recipient, 1));
        op.signature = sig;
    }

    /// forge-config: default.fuzz.runs = 1000
    function testFuzz_nonceMustBindLeafEpochAndSequence(uint256 nonce) public {
        uint256 expected = nonce == account.nonceFor(0, 9) ? 0 : 1;
        assertEq(validate(opWith(nonce, sigA9), HF), expected);
    }

    /// forge-config: default.fuzz.runs = 1000
    function testFuzz_nonceOneBitOffFails(uint8 bit) public {
        uint256 nonce = account.nonceFor(0, 9) ^ (uint256(1) << bit);
        assertEq(validate(opWith(nonce, sigA9), HF), 1);
    }

    function testFuzz_garbageSignatureNeverValidates(bytes32 h, uint16 q, bytes32 seed) public {
        q = uint16(bound(q, 0, 1023));
        bytes memory sig = new bytes(2508);
        for (uint256 i = 0; i < 2508; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i));
            for (uint256 j = 0; j < 32 && i + j < 2508; j++) sig[i + j] = w[j];
        }
        assembly {
            let p := add(sig, 32)
            mstore(p, or(and(mload(p), not(shl(192, 0xffffffffffffffff))), shl(192, or(shl(32, q), 3))))
            let t := add(p, 2184)
            mstore(t, or(and(mload(t), not(shl(224, 0xffffffff))), shl(224, 6)))
        }
        assertEq(validate(opWith(account.nonceFor(0, q), sig), h), 1);
        assertEq(account.leavesUsed(), 0);
    }

    /// forge-config: default.fuzz.runs = 1000
    function testFuzz_gasCostCapMatchesFormula(uint64 vgl, uint64 cgl, uint64 pvg, uint64 maxFee) public {
        PackedUserOperation memory op = opWith(account.nonceFor(0, 9), sigA9);
        op.accountGasLimits = bytes32((uint256(vgl) << 128) | uint256(cgl));
        op.preVerificationGas = pvg;
        op.gasFees = bytes32((uint256(1) << 128) | uint256(maxFee));
        bool ok = maxFee != 0 && (uint256(vgl) + cgl + pvg) * maxFee <= 0.01 ether;
        assertEq(validate(op, HF), ok ? 0 : 1);
    }

    function testFuzz_hugePreVerificationGasRejected(uint256 pvg) public {
        pvg = bound(pvg, uint256(type(uint128).max) + 1, type(uint256).max);
        PackedUserOperation memory op = opWith(account.nonceFor(0, 9), sigA9);
        op.preVerificationGas = pvg;
        assertEq(validate(op, HF), 1);
    }

    function testFuzz_spendNeverExceedsLimit(uint128 limit, uint256[12] memory amounts, uint32[12] memory gaps) public {
        limit = uint128(bound(limit, 0, 5 ether));
        PQAccountV2 a = new PQAccountV2(IEntryPoint(address(ep)), TEST_I, TEST_ROOT, limit);
        vm.deal(address(a), 1000 ether);
        uint256 period = type(uint256).max;
        uint256 spent;
        for (uint256 i = 0; i < 12; i++) {
            vm.warp(block.timestamp + bound(gaps[i], 0, 30 hours));
            uint256 amount = bound(amounts[i], 0, 3 ether);
            uint256 p = block.timestamp / 1 days;
            if (p != period) (period, spent) = (p, 0);
            bool expectOk = amount == 0 || spent + amount <= limit;
            vm.prank(address(ep));
            try a.execute(recipient, amount, "") {
                assertTrue(expectOk, "spend over the limit succeeded");
                spent += amount;
                assertLe(spent, limit);
                assertEq(a.spentToday(), spent);
            } catch {
                assertFalse(expectOk, "spend within the limit failed");
            }
        }
    }

    function testFuzz_limitChangeTiming(uint128 start, uint128 next, uint32 elapsed) public {
        start = uint128(bound(start, 0, 100 ether));
        next = uint128(bound(next, 0, 100 ether));
        PQAccountV2 a = new PQAccountV2(IEntryPoint(address(ep)), TEST_I, TEST_ROOT, start);
        vm.prank(address(ep));
        a.setDailyLimit(next);
        vm.warp(block.timestamp + elapsed);
        uint128 expected = next <= start || elapsed >= 48 hours ? next : start;
        assertEq(a.dailyLimit(), expected);
    }

    function testFuzz_allowlistNeverEarly(uint32 elapsed) public {
        vm.prank(address(ep));
        account.setAllowlisted(recipient, true);
        vm.warp(block.timestamp + elapsed);
        assertEq(account.isAllowlisted(recipient), elapsed >= 48 hours);
    }

    /// forge-config: default.fuzz.runs = 1000
    function testFuzz_rotationNeverEarly(uint32 delay, uint32 elapsed) public {
        delay = uint32(bound(delay, 48 hours, 30 days));
        elapsed = uint32(bound(elapsed, 0, 60 days));
        vm.prank(address(ep));
        account.setSecurityDelay(delay);
        // as the EntryPoint does it: validation records the proposal, the execution call starts the delay
        PackedUserOperation memory prop = buildOp(account.nonceFor(0, 1008), abi.encodeCall(PQAccountV2.proposeKeyRotation, (B_I, B_ROOT)));
        prop.signature = sigP;
        assertEq(validate(prop, HP), 0);
        vm.prank(address(ep));
        account.proposeKeyRotation(B_I, B_ROOT);
        uint256 executeAfter = T0 + delay;

        // the pending key's activation op is never valid before executeAfter
        PackedUserOperation memory fin = buildOp(account.nonceFor(1, 0), abi.encodeCall(PQAccountV2.finalizeKeyRotation, (B_ROOT)));
        fin.signature = sigB0;
        uint256 vd = validate(fin, HB);
        assertEq(uint160(vd), 0);
        assertEq(uint48(vd >> 160), 0);
        assertEq(uint48(vd >> 208), executeAfter);

        vm.warp(T0 + elapsed);
        vm.prank(address(ep));
        try account.finalizeKeyRotation(B_ROOT) {
            assertGe(block.timestamp, executeAfter, "rotation took effect early");
            assertEq(account.lmsRoot(), B_ROOT);
        } catch {
            assertLt(block.timestamp, executeAfter, "rotation blocked after the delay");
            assertEq(account.lmsRoot(), TEST_ROOT);
        }
    }

    function testFuzz_securityDelayBounds(uint32 d) public {
        bool ok = d >= 1 hours && d <= 30 days;
        vm.prank(address(ep));
        try account.setSecurityDelay(d) {
            assertTrue(ok);
        } catch {
            assertFalse(ok);
        }
    }
}
