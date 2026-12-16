// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {console} from "forge-std/console.sol";
import {IAccount} from "account-abstraction/interfaces/IAccount.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccount} from "../src/PQAccount.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

/// @dev Stands in for the EntryPoint and measures the validateUserOp call frame from the caller side.
contract ValidateProbe {
    function measure(IAccount a, PackedUserOperation calldata op, bytes32 h) external returns (uint256 used, uint256 vd) {
        uint256 g = gasleft();
        vd = a.validateUserOp(op, h, 0);
        used = g - gasleft();
    }
}

/// @notice validateUserOp gas, V1 vs V2, same keys, leaves, hashes and signatures.
///         Run with --isolate so every measurement is its own transaction (cold storage, fresh SSTORE pricing):
///         forge test --match-contract ValidateGasV1V2 --isolate -vv
contract ValidateGasV1V2 is V2TestBase {
    uint256 internal constant N = 32;
    ValidateProbe internal probe;
    PQAccount internal v1;
    PQAccountV2 internal v2;

    function setUp() public {
        probe = new ValidateProbe();
        v1 = new PQAccount(IEntryPoint(address(probe)), TEST_I, TEST_ROOT);
        v2 = new PQAccountV2(IEntryPoint(address(probe)), TEST_I, TEST_ROOT, LIMIT);
        vm.createDir("gas-report", true);
    }

    function test_validateUserOpGasV1vsV2() public {
        uint256[] memory a = new uint256[](N);
        uint256[] memory b = new uint256[](N);
        for (uint256 k = 0; k < N; k++) {
            bytes32 h = keccak256(abi.encode("v1v2", k));
            PackedUserOperation memory op;
            op.nonce = v1.nonceForLeaf(k);
            op.callData = abi.encodeCall(PQAccountV2.execute, (recipient, 1, ""));
            op.accountGasLimits = bytes32((uint256(300_000) << 128) | uint256(100_000));
            op.preVerificationGas = 100_000;
            op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei));
            op.signature = lmsSign(k, h, 256);
            uint256 vd;
            op.sender = address(v1);
            (a[k], vd) = probe.measure(IAccount(address(v1)), op, h);
            require(vd == 0, "v1 rejected");
            op.sender = address(v2);
            (b[k], vd) = probe.measure(IAccount(address(v2)), op, h);
            require(vd == 0, "v2 rejected");
        }
        (uint256 m1, uint256 lo1, uint256 hi1) = stats(a);
        (uint256 m2, uint256 lo2, uint256 hi2) = stats(b);
        int256 dMean = int256(m2) - int256(m1);
        console.log("validateUserOp V1 mean %s min %s max %s", m1, lo1, hi1);
        console.log("validateUserOp V2 mean %s min %s max %s", m2, lo2, hi2);
        console.log("delta mean (V2 - V1): %s", vm.toString(dMean));
        string memory json = string.concat(
            '{"N":', vm.toString(N), ',"signerGrind":256,"v1":{"mean":', vm.toString(m1), ',"min":', vm.toString(lo1),
            ',"max":', vm.toString(hi1), '},"v2":{"mean":', vm.toString(m2), ',"min":', vm.toString(lo2), ',"max":',
            string.concat(vm.toString(hi2), '},"deltaMean":', vm.toString(dMean), "}")
        );
        vm.writeFile("gas-report/validate-v1-v2.json", json);
    }

    function stats(uint256[] memory xs) internal pure returns (uint256 mean, uint256 mn, uint256 mx) {
        mn = type(uint256).max;
        uint256 sum;
        for (uint256 i = 0; i < xs.length; i++) {
            sum += xs[i];
            if (xs[i] < mn) mn = xs[i];
            if (xs[i] > mx) mx = xs[i];
        }
        mean = sum / xs.length;
    }
}
