// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {console} from "forge-std/console.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {AccountTestBase} from "./utils/AccountTestBase.sol";
import {GasProbe} from "../script/GasProbe.sol";

/// @notice Gas benchmark: N signatures at distinct leaves over distinct userOps, for each signer grind setting.
///         Reports verifier execution gas, measured inline with gasleft() by GasProbe (the same probe the node
///         benchmark uses). validateUserOp and handleOps are measured on a node by signer/bench/bench.ts, which
///         reads exact call frames with debug_traceCall and real receipts.
///         Run with: forge test --match-contract GasBenchmark -vv
contract GasBenchmark is AccountTestBase {
    uint256 internal constant N = 64;
    GasProbe internal harness;

    struct Series {
        uint256[] verifyAsm;
        uint256[] verifyRef;
        uint256[] steps;
    }

    function setUp() public {
        setUpAccount();
        harness = new GasProbe();
        vm.createDir("gas-report", true);
    }

    function test_gasBenchmark() public {
        string memory json = "{";
        uint256[3] memory grinds = [uint256(1), 256, 4096];
        for (uint256 g = 0; g < grinds.length; g++) {
            Series memory s = run(grinds[g], g * N);
            string memory key = string.concat("grind_", vm.toString(grinds[g]));
            console.log("== signer grind = %s (C candidates tried per signature), N = %s ==", grinds[g], N);
            json = string.concat(json, g == 0 ? "" : ",", '"', key, '":{', row("verifier_asm", s.verifyAsm), ",",
                row("verifier_ref", s.verifyRef), ",", row("chain_steps", s.steps), ",", fit(s), "}");
        }
        vm.writeFile("gas-report/local.json", string.concat(json, "}"));
    }

    function run(uint256 grind, uint256 leafOffset) internal returns (Series memory s) {
        s.verifyAsm = new uint256[](N);
        s.verifyRef = new uint256[](N);
        s.steps = new uint256[](N);
        for (uint256 k = 0; k < N; k++) {
            uint256 q = leafOffset + k;
            bytes32 h = keccak256(abi.encode("bench", grind, k));
            PackedUserOperation memory op;
            op.signature = lmsSign(q, h, grind);
            s.steps[k] = chainSteps(q, op.signature, h);

            (bool ok, uint256 used) = harness.measureVerify(TEST_I, TEST_ROOT, h, op.signature);
            s.verifyAsm[k] = used;
            require(ok, "asm verify failed");

            (ok, used) = harness.measureVerifyRef(TEST_I, TEST_ROOT, h, op.signature);
            s.verifyRef[k] = used;
            require(ok, "ref verify failed");

        }
    }

    function chainSteps(uint256 q, bytes memory sig, bytes32 h) internal pure returns (uint256 steps) {
        bytes32 C;
        assembly { C := mload(add(sig, 40)) }
        bytes32 Q = sha256(abi.encodePacked(TEST_I, uint32(q), uint16(0x8181), C, h));
        uint256 sum;
        for (uint256 i = 0; i < 64; i++) sum += 15 - ((uint256(Q) >> (252 - 4 * i)) & 0xf);
        steps = sum + (15 - ((sum >> 8) & 0xf)) + (15 - ((sum >> 4) & 0xf)) + (15 - (sum & 0xf));
    }

    function row(string memory name, uint256[] memory xs) internal pure returns (string memory) {
        (uint256 mean, uint256 mn, uint256 mx, uint256 p95) = stats(xs);
        console.log(string.concat(pad(name), " mean ", vm.toString(mean), "  min ", vm.toString(mn),
            string.concat("  max ", vm.toString(mx), "  p95 ", vm.toString(p95))));
        return string.concat('"', name, '":{"mean":', vm.toString(mean), ',"min":', vm.toString(mn), ',"max":',
            vm.toString(mx), ',"p95":', vm.toString(p95), "}");
    }

    /// @dev Least-squares fit gas = a + b * steps for the optimized verifier, extrapolated to the worst case
    ///      of 990 chain steps (all 64 message digits 0), an upper bound for any input of the right length.
    function fit(Series memory s) internal pure returns (string memory) {
        int256 n = int256(N);
        int256 sx; int256 sy; int256 sxx; int256 sxy;
        for (uint256 k = 0; k < N; k++) {
            int256 x = int256(s.steps[k]);
            int256 y = int256(s.verifyAsm[k]);
            sx += x; sy += y; sxx += x * x; sxy += x * y;
        }
        int256 b1000 = ((n * sxy - sx * sy) * 1000) / (n * sxx - sx * sx);
        int256 a = (sy * 1000 - b1000 * sx) / (n * 1000);
        int256 worst = a + (b1000 * 990) / 1000;
        console.log(string.concat(pad("fit verifier_asm"), " = ", vm.toString(a), " + ", vm.toString(b1000),
            "/1000 * steps ; worst case (990 steps) = ", vm.toString(worst)));
        return string.concat('"fit_verifier_asm":{"intercept":', vm.toString(a), ',"per_step_milli":',
            vm.toString(b1000), ',"worst_case_990_steps":', vm.toString(worst), "}");
    }

    function stats(uint256[] memory xs) internal pure returns (uint256 mean, uint256 mn, uint256 mx, uint256 p95) {
        uint256[] memory a = new uint256[](xs.length);
        uint256 sum;
        for (uint256 i = 0; i < xs.length; i++) { a[i] = xs[i]; sum += xs[i]; }
        for (uint256 i = 1; i < a.length; i++) {
            uint256 v = a[i];
            uint256 j = i;
            while (j > 0 && a[j - 1] > v) { a[j] = a[j - 1]; j--; }
            a[j] = v;
        }
        mean = sum / a.length;
        mn = a[0];
        mx = a[a.length - 1];
        p95 = a[(95 * a.length + 99) / 100 - 1];
    }

    function pad(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        if (b.length >= 20) return s;
        bytes memory out = new bytes(20);
        for (uint256 i = 0; i < 20; i++) out[i] = i < b.length ? b[i] : bytes1(" ");
        return string(out);
    }
}
