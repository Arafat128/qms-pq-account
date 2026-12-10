// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {AccountTestBase} from "./utils/AccountTestBase.sol";
import {PQAccount} from "../src/PQAccount.sol";

contract PQAccountTest is AccountTestBase {
    function setUp() public {
        setUpAccount();
    }

    function failedOp(string memory reason) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, reason);
    }

    function test_validOpExecutes() public {
        (PackedUserOperation memory op,) = signedOp(0, transferCall(1 ether), 1);
        submit(op);
        assertEq(recipient.balance, 1 ether);
        assertEq(ep.getNonce(address(account), uint192(account.nonceForLeaf(0) >> 64)), 1);
    }

    function test_leavesCanBeSkippedAndUsedOutOfOrder() public {
        (PackedUserOperation memory a,) = signedOp(7, transferCall(1), 1);
        (PackedUserOperation memory b,) = signedOp(3, transferCall(2), 1);
        submit(a);
        submit(b);
        assertEq(recipient.balance, 3);
    }

    function test_reusedLeafFails_differentOp() public {
        (PackedUserOperation memory a,) = signedOp(5, transferCall(1), 1);
        submit(a);
        (PackedUserOperation memory b,) = signedOp(5, transferCall(2), 1);
        vm.expectRevert(failedOp("AA25 invalid account nonce"));
        submit(b);
    }

    function test_replayedOpFails() public {
        (PackedUserOperation memory a,) = signedOp(5, transferCall(1), 1);
        submit(a);
        vm.expectRevert(failedOp("AA25 invalid account nonce"));
        submit(a);
    }

    function test_reusedLeafWithBumpedSequenceFails() public {
        (PackedUserOperation memory a,) = signedOp(5, transferCall(1), 1);
        submit(a);
        PackedUserOperation memory b = buildOp(account.nonceForLeaf(5) | 1, transferCall(2));
        b.signature = lmsSign(5, ep.getUserOpHash(b));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(b);
    }

    function test_leafNonceMismatchFails() public {
        PackedUserOperation memory op = buildOp(account.nonceForLeaf(4), transferCall(1));
        op.signature = lmsSign(3, ep.getUserOpHash(op));
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_tamperedSignatureFails() public {
        (PackedUserOperation memory op,) = signedOp(2, transferCall(1), 1);
        op.signature[100] ^= 0x01;
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_tamperedOpFails() public {
        (PackedUserOperation memory op,) = signedOp(2, transferCall(1), 1);
        op.callData = transferCall(2 ether);
        vm.expectRevert(failedOp("AA24 signature error"));
        submit(op);
    }

    function test_validateUserOpReturnsFailureInsteadOfReverting() public {
        (PackedUserOperation memory op, bytes32 h) = signedOp(2, transferCall(1), 1);
        vm.prank(address(ep));
        assertEq(account.validateUserOp(op, h, 0), 0);
        vm.prank(address(ep));
        assertEq(account.validateUserOp(op, h ^ bytes32(uint256(1)), 0), 1);
        op.signature = "";
        vm.prank(address(ep));
        assertEq(account.validateUserOp(op, h, 0), 1);
    }

    function test_onlyEntryPointCanCall() public {
        PackedUserOperation memory op;
        vm.expectRevert("account: not from EntryPoint");
        account.validateUserOp(op, bytes32(0), 0);
        vm.expectRevert(PQAccount.NotEntryPoint.selector);
        account.execute(recipient, 1, "");
    }

    function test_rotateKeyOnlyViaSelfAndBumpsEpoch() public {
        vm.expectRevert(PQAccount.NotSelf.selector);
        account.rotateKey(bytes16(uint128(1)), bytes32(uint256(2)));

        // Rotating to the same test key keeps the fixture small; it shows the epoch bump moves nonce keys so
        // leaf 0 is usable again. A real rotation installs a fresh key from a new keystore.
        bytes memory rotate = abi.encodeCall(PQAccount.rotateKey, (TEST_I, TEST_ROOT));
        (PackedUserOperation memory op,) = signedOp(0, abi.encodeCall(PQAccount.execute, (address(account), 0, rotate)), 1);
        submit(op);
        assertEq(account.keyEpoch(), 1);

        (PackedUserOperation memory next,) = signedOp(0, transferCall(1), 1);
        assertEq(next.nonce, (uint256(1) << 96));
        submit(next);
        assertEq(recipient.balance, 1);
    }
}
