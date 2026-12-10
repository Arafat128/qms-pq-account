// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {AccountTestBase} from "./utils/AccountTestBase.sol";
import {PQAccount} from "../src/PQAccount.sol";
import {PQAccountFactory} from "../src/PQAccountFactory.sol";

contract PQAccountFactoryTest is AccountTestBase {
    PQAccountFactory internal factory;

    function setUp() public {
        setUpAccount();
        factory = new PQAccountFactory(ep);
    }

    function test_predictsAndIsIdempotent() public {
        address predicted = factory.getAddress(TEST_I, TEST_ROOT, 7);
        PQAccount a = factory.createAccount(TEST_I, TEST_ROOT, 7);
        assertEq(address(a), predicted);
        assertEq(address(factory.createAccount(TEST_I, TEST_ROOT, 7)), predicted);
        assertEq(a.lmsRoot(), TEST_ROOT);
        assertTrue(factory.getAddress(TEST_I, bytes32(uint256(1)), 7) != predicted);
    }

    function test_counterfactualDeployThroughEntryPoint() public {
        address sender = factory.getAddress(TEST_I, TEST_ROOT, 0);
        vm.deal(sender, 1 ether);
        PackedUserOperation memory op = buildOp(0, abi.encodeCall(PQAccount.execute, (recipient, 1, "")));
        op.sender = sender;
        op.initCode = abi.encodePacked(address(factory), abi.encodeCall(factory.createAccount, (TEST_I, TEST_ROOT, 0)));
        op.accountGasLimits = bytes32((uint256(1_500_000) << 128) | uint256(100_000));
        op.signature = lmsSign(0, ep.getUserOpHash(op));
        submit(op);
        assertGt(sender.code.length, 0);
        assertEq(recipient.balance, 1);
    }
}
