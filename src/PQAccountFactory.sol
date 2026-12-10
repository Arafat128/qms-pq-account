// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PQAccount} from "./PQAccount.sol";

/// @title PQAccountFactory
/// @notice CREATE2 factory for PQAccount, usable as the `factory` in a UserOperation's initCode.
///         The LMS public key is part of the init code, so an address commits to its key and cannot be front-run
///         with a different one.
contract PQAccountFactory {
    IEntryPoint public immutable entryPoint;

    event AccountCreated(address indexed account, bytes16 I, bytes32 root, uint256 salt);

    constructor(IEntryPoint entryPoint_) {
        entryPoint = entryPoint_;
    }

    function createAccount(bytes16 I, bytes32 root, uint256 salt) external returns (PQAccount account) {
        address predicted = getAddress(I, root, salt);
        if (predicted.code.length > 0) return PQAccount(payable(predicted));
        account = new PQAccount{salt: bytes32(salt)}(entryPoint, I, root);
        emit AccountCreated(address(account), I, root, salt);
    }

    function getAddress(bytes16 I, bytes32 root, uint256 salt) public view returns (address) {
        bytes32 initHash = keccak256(abi.encodePacked(type(PQAccount).creationCode, abi.encode(entryPoint, I, root)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(salt), initHash)))));
    }
}
