// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IAccount} from "account-abstraction/interfaces/IAccount.sol";
import {LMSVerifier} from "../src/LMSVerifier.sol";
import {LMSVerifierRef} from "../src/LMSVerifierRef.sol";

/// @notice Read-only gas probe for live nodes (works through eth_call, no funds needed).
///         measureVerify*: verifier execution gas, measured inline with gasleft().
///         measure: stands in for the EntryPoint, calls validateUserOp the same way and returns the gas spent
///         across the call (callee execution plus CALL overhead).
contract GasProbe {
    function measureVerify(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig)
        external
        view
        returns (bool ok, uint256 gasUsed)
    {
        uint256 g = gasleft();
        ok = LMSVerifier.verify(I, root, message, sig);
        gasUsed = g - gasleft();
    }

    function measureVerifyRef(bytes16 I, bytes32 root, bytes32 message, bytes calldata sig)
        external
        view
        returns (bool ok, uint256 gasUsed)
    {
        uint256 g = gasleft();
        ok = LMSVerifierRef.verify(I, root, message, sig);
        gasUsed = g - gasleft();
    }

    function measure(PackedUserOperation calldata op, bytes32 userOpHash)
        external
        returns (uint256 validationData, uint256 gasUsed)
    {
        uint256 g = gasleft();
        validationData = IAccount(op.sender).validateUserOp(op, userOpHash, 0);
        gasUsed = g - gasleft();
    }
}
