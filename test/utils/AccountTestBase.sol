// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {EntryPoint} from "account-abstraction/core/EntryPoint.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {LmsTestBase} from "./LmsTestBase.sol";
import {PQAccount} from "../../src/PQAccount.sol";

abstract contract AccountTestBase is LmsTestBase {
    EntryPoint internal ep;
    PQAccount internal account;
    address payable internal beneficiary = payable(makeAddr("beneficiary"));
    address internal recipient = makeAddr("recipient");

    function setUpAccount() internal {
        ep = new EntryPoint();
        account = new PQAccount(IEntryPoint(address(ep)), TEST_I, TEST_ROOT);
        vm.deal(address(account), 10 ether);
    }

    function buildOp(uint256 nonce, bytes memory callData) internal view returns (PackedUserOperation memory op) {
        op.sender = address(account);
        op.nonce = nonce;
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(450_000) << 128) | uint256(100_000));
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei));
    }

    function transferCall(uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(PQAccount.execute, (recipient, amount, ""));
    }

    function signedOp(uint256 q, bytes memory callData, uint256 grind) internal returns (PackedUserOperation memory op, bytes32 h) {
        op = buildOp(account.nonceForLeaf(q), callData);
        h = ep.getUserOpHash(op);
        op.signature = lmsSign(q, h, grind);
    }

    function submit(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(beneficiary, beneficiary);
        ep.handleOps(ops, beneficiary);
    }
}
