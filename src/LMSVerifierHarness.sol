// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {LMSVerifier} from "./LMSVerifier.sol";
import {LMSVerifierRef} from "./LMSVerifierRef.sol";

/// @notice Thin external wrapper used for gas benchmarks and for measuring verifier gas on QMS.
contract LMSVerifierHarness {
    function verify(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) external view returns (bool) {
        return LMSVerifier.verify(I, root, message, sig);
    }

    function verifyRef(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig) external pure returns (bool) {
        return LMSVerifierRef.verify(I, root, message, sig);
    }
}
