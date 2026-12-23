// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PQAccountV2} from "./PQAccountV2.sol";

/// @title PQAccountV2Factory
/// @notice CREATE2 factory for PQAccountV2, usable as the factory in a UserOperation's initCode. The LMS public key
///         and the initial daily limit are part of the init code, so an address commits to both and cannot be
///         front-run with different values. Accounts are plain contracts (no proxy, no initializer), so there is
///         nothing to re-initialize.
contract PQAccountV2Factory {
    /// @notice Version of the PQAccountV2 code this factory deploys (2.4: per-token ERC-20 daily outflow caps).
    string public constant ACCOUNT_VERSION = "2.4";
    IEntryPoint public immutable entryPoint;

    event AccountCreated(address indexed account, bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt);

    constructor(IEntryPoint entryPoint_) {
        entryPoint = entryPoint_;
    }

    function createAccount(bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt)
        external
        returns (PQAccountV2 account)
    {
        address predicted = getAddress(I, root, dailyLimit, salt);
        if (predicted.code.length > 0) return PQAccountV2(payable(predicted));
        account = new PQAccountV2{salt: bytes32(salt)}(entryPoint, I, root, dailyLimit);
        emit AccountCreated(address(account), I, root, dailyLimit, salt);
    }

    function getAddress(bytes16 I, bytes32 root, uint128 dailyLimit, uint256 salt) public view returns (address) {
        bytes32 initHash =
            keccak256(abi.encodePacked(type(PQAccountV2).creationCode, abi.encode(entryPoint, I, root, dailyLimit)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(salt), initHash)))));
    }
}
