// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";
import {PQAccountV2Factory} from "../src/PQAccountV2Factory.sol";

contract PQAccountV2FactoryTest is V2TestBase {
    PQAccountV2Factory internal factory;

    function setUp() public {
        setUpV2();
        factory = new PQAccountV2Factory(ep);
    }

    function test_factoryVersionAndPredicts() public {
        assertEq(factory.ACCOUNT_VERSION(), "2.4");
        address predicted = factory.getAddress(TEST_I, TEST_ROOT, LIMIT, 0);
        PQAccountV2 a = factory.createAccount(TEST_I, TEST_ROOT, LIMIT, 0);
        assertEq(address(a), predicted);
        assertEq(address(factory.createAccount(TEST_I, TEST_ROOT, LIMIT, 0)), predicted);
        assertEq(a.lmsRoot(), TEST_ROOT);
        assertEq(a.VERSION(), "2.4");
        assertFalse(a.finalizeTried());
    }

    function test_counterfactualDeployThroughEntryPoint() public {
        address sender = factory.getAddress(TEST_I, TEST_ROOT, LIMIT, 1);
        vm.deal(sender, 1 ether);
        PackedUserOperation memory op = buildOpFor(sender, account.nonceFor(0, 0), transferCall(recipient, 1));
        op.initCode = abi.encodePacked(address(factory), abi.encodeCall(factory.createAccount, (TEST_I, TEST_ROOT, LIMIT, 1)));
        op.accountGasLimits = bytes32((uint256(5_000_000) << 128) | uint256(300_000));
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        op.signature = lmsSign(0, ep.getUserOpHash(op));
        submit(op);
        assertGt(sender.code.length, 0);
        assertEq(recipient.balance, 1);
        assertEq(PQAccountV2(payable(sender)).VERSION(), "2.4");
    }
}
