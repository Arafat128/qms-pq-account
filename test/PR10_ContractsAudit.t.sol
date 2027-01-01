// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";
import {PQAccountV2Factory} from "../src/PQAccountV2Factory.sol";

/// @dev Hybrid ERC-20 + ERC-721 (e.g. ERC-404 / DN404) implementing full ERC-165 (0x01ffc9a7, 0x80ac58cd, 0xffffffff=false)
///      as well as ERC-20 transfer / increaseAllowance.
contract HybridErc404Token is IERC165 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        if (id == 0xffffffff) return false;
        return id == 0x01ffc9a7 || id == 0x80ac58cd;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function increaseAllowance(address spender, uint256 addedValue) external returns (bool) {
        allowance[msg.sender][spender] += addedValue;
        return true;
    }
}

/// @dev Non-ERC-165 ERC-20 whose fallback returns abi.encode(true) for unknown selectors (returns true for 0xffffffff).
contract PermissiveFallbackErc20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    fallback() external {
        assembly {
            mstore(0, 1)
            return(0, 32)
        }
    }
}

/// @dev ERC-20 whose fallback returns a non-boolean 32-byte word (uint256(42)) for unknown selectors.
contract NonBoolFallbackErc20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    fallback() external {
        assembly {
            mstore(0, 42)
            return(0, 32)
        }
    }
}

contract ReentrantTarget {
    PQAccountV2 public acct;
    bool public reentered;

    constructor(PQAccountV2 a) {
        acct = a;
    }

    receive() external payable {
        // Attempt to reenter execute() during native ETH outflow
        try acct.execute(address(this), 1, "") {
            reentered = true;
        } catch {}
    }
}

contract PR10_ContractsAuditTest is V2TestBase {
    PQAccountV2Factory internal factory;

    function setUp() public {
        setUpV2();
        factory = new PQAccountV2Factory(ep);
    }

    function asEP() internal {
        vm.prank(address(ep));
    }

    // ---------------------------------------------------------------- Area 1: Redeploy trap & factory

    function test_redeployTrap_createAccountIdempotentAndFrontRunSafe() public {
        address predicted = factory.getAddress(TEST_I, TEST_ROOT, LIMIT, 77);

        // Attacker front-runs counterfactual deploy by calling factory directly
        address attacker = address(0xBAD);
        vm.prank(attacker);
        PQAccountV2 deployed = factory.createAccount(TEST_I, TEST_ROOT, LIMIT, 77);
        assertEq(address(deployed), predicted);
        assertEq(deployed.lmsI(), TEST_I);
        assertEq(deployed.lmsRoot(), TEST_ROOT);
        assertEq(deployed.dailyLimit(), LIMIT);

        // Calling createAccount a second time is idempotent and returns same address
        PQAccountV2 second = factory.createAccount(TEST_I, TEST_ROOT, LIMIT, 77);
        assertEq(address(second), predicted);

        // Victim's UserOp with initCode fails AA10 without spending leaf 0 or losing funds
        vm.deal(predicted, 1 ether);
        PackedUserOperation memory opWithInit = buildOpFor(predicted, deployed.nonceFor(0, 0), transferCall(recipient, 1));
        opWithInit.initCode = abi.encodePacked(address(factory), abi.encodeCall(factory.createAccount, (TEST_I, TEST_ROOT, LIMIT, 77)));
        opWithInit.accountGasLimits = bytes32((uint256(5_000_000) << 128) | uint256(300_000));
        opWithInit.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        opWithInit.signature = lmsSign(0, ep.getUserOpHash(opWithInit));

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = opWithInit;
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA10 sender already constructed"));
        ep.handleOps(ops, payable(beneficiary));
        assertEq(deployed.leavesUsed(), 0);

        // Victim retries without initCode on the same leaf 0 -> succeeds
        PackedUserOperation memory opNoInit = buildOpFor(predicted, deployed.nonceFor(0, 0), transferCall(recipient, 1));
        opNoInit.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        opNoInit.signature = lmsSign(0, ep.getUserOpHash(opNoInit));
        submit(opNoInit);
        assertEq(recipient.balance, 1);
        assertEq(deployed.leavesUsed(), 1);
    }

    function test_redeployTrap_distinctAddressesOnParamChangeAndZeroKeyReverts() public {
        address a0 = factory.getAddress(TEST_I, TEST_ROOT, LIMIT, 0);
        address aSalt = factory.getAddress(TEST_I, TEST_ROOT, LIMIT, 1);
        address aLimit = factory.getAddress(TEST_I, TEST_ROOT, LIMIT + 1, 0);
        address aRoot = factory.getAddress(TEST_I, bytes32(uint256(TEST_ROOT) ^ 1), LIMIT, 0);
        address aI = factory.getAddress(bytes16(uint128(TEST_I) ^ 1), TEST_ROOT, LIMIT, 0);
        assertTrue(a0 != aSalt && a0 != aLimit && a0 != aRoot && a0 != aI);

        vm.expectRevert(PQAccountV2.InvalidKey.selector);
        factory.createAccount(bytes16(0), TEST_ROOT, LIMIT, 0);

        vm.expectRevert(PQAccountV2.InvalidKey.selector);
        factory.createAccount(TEST_I, bytes32(0), LIMIT, 0);
    }

    // ---------------------------------------------------------------- Area 2: Differential address derivation vs wallet-core

    function test_differential_addressMatchesWalletCorePredictAccountAddress() public {
        address epV07 = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
        address mockV24Factory = 0x1111111111111111111111111111111111112424;
        deployCodeTo("PQAccountV2Factory.sol:PQAccountV2Factory", abi.encode(IEntryPoint(epV07)), mockV24Factory);
        PQAccountV2Factory f = PQAccountV2Factory(mockV24Factory);

        // Vectors generated by packages/wallet-core/src/userop.ts:predictAccountAddress
        _checkVector(f, bytes16(0x0102030405060708090a0b0c0d0e0f10), bytes32(0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa), 10000000000000000000, 0, 0x0cf471b1bBaE0727AbFB25EaA47D660484127e96, 0xb1D8D42F1cd7E7Aa22B27B25B831CDE680C31385);
        _checkVector(f, bytes16(0xdeadbeefcafebabe1122334455667788), bytes32(0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef), 0, 1, 0x18AA4b5680C0C719850e5aeF6544b66c32EFaD3E, 0x50e4fd36eAED428afB3C6C66EC27b3a53ebe1a41);
        _checkVector(f, bytes16(0xffffffffffffffffffffffffffffffff), bytes32(uint256(1)), type(uint128).max, type(uint256).max, 0x30d1Dc52dfDE09c27eA32E6d5D631a4F30993B8C, 0x5Ad11834C88B388cfC2bB0D7Be5C563A1ae91FF9);
        _checkVector(f, bytes16(uint128(1)), bytes32(0x99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbbaa), 5000000000000000000, 42, 0xF08f49f3DcC0E1c9D805D7312617Fcb87b5b5244, 0xDCB6fFD2a098DB912289762D003844450F3Ec73C);
    }

    function _checkVector(
        PQAccountV2Factory f,
        bytes16 I,
        bytes32 root,
        uint128 limit,
        uint256 salt,
        address expectedV24,
        address expectedV22
    ) internal {
        address got = f.getAddress(I, root, limit, salt);
        assertEq(got, expectedV24, "wallet-core predictAccountAddress mismatch");
        assertTrue(got != expectedV22, "v2.4 address collided with v2.2");
        PQAccountV2 created = f.createAccount(I, root, limit, salt);
        assertEq(address(created), expectedV24, "deployed address mismatch");
    }

    // ---------------------------------------------------------------- Area 4: Deploy gas vs VERIFICATION_GAS_WITH_DEPLOY

    function test_v24DeployGasExceedsWalletFloor4500000() public {
        address sender = factory.getAddress(TEST_I, TEST_ROOT, LIMIT, 999);
        vm.deal(sender, 1 ether);
        PackedUserOperation memory op = buildOpFor(sender, account.nonceFor(0, 0), transferCall(recipient, 1));
        op.initCode = abi.encodePacked(address(factory), abi.encodeCall(factory.createAccount, (TEST_I, TEST_ROOT, LIMIT, 999)));
        // wallet-core constants.ts VERIFICATION_GAS_WITH_DEPLOY = 4_500_000n
        op.accountGasLimits = bytes32((uint256(4_500_000) << 128) | uint256(200_000));
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        op.signature = lmsSign(0, ep.getUserOpHash(op));

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.expectRevert(); // AA13 initCode failed or OOG / AA23 OOG
        ep.handleOps(ops, payable(beneficiary));
        assertEq(sender.code.length, 0, "should not deploy at 4.5M verificationGasLimit");

        // 6_000_000 is the wallet floor for a v2.4 deploy (V24_VERIFICATION_GAS_WITH_DEPLOY).
        op.accountGasLimits = bytes32((uint256(6_000_000) << 128) | uint256(200_000));
        op.signature = lmsSign(0, ep.getUserOpHash(op));
        uint256 g0 = gasleft();
        submit(op);
        uint256 gUsed = g0 - gasleft();
        emit log_named_uint("v2.4 counterfactual handleOps gas used", gUsed);
        assertGt(sender.code.length, 0);
        assertLt(gUsed, 6_000_000, "remeasured deploy gas must stay under the 6M verification floor");
    }

    // ---------------------------------------------------------------- Area 3: P10C-01, P10C-02, P10C-03 regressions

    function test_P10C01_erc20TransferAndIncreaseAllowanceNotSkippedOnErc721Target() public {
        HybridErc404Token hybrid = new HybridErc404Token();
        hybrid.mint(address(account), 10 ether);
        assertEq(account.tokenDailyLimit(address(hybrid)), 0);

        // transfer(address,uint256) is NOT an ERC-721 selector; must enforce tokenDailyLimit
        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(hybrid), 0, 1 ether)
        );
        account.execute(
            address(hybrid), 0, abi.encodeWithSelector(HybridErc404Token.transfer.selector, recipient, 1 ether)
        );

        // increaseAllowance(address,uint256) is NOT an ERC-721 selector; must enforce tokenDailyLimit
        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(hybrid), 0, 1 ether)
        );
        account.execute(
            address(hybrid), 0, abi.encodeWithSelector(HybridErc404Token.increaseAllowance.selector, recipient, 1 ether)
        );
    }

    function test_P10C02_permissiveFallbackErc20CannotBypassTokenCap() public {
        PermissiveFallbackErc20 tok = new PermissiveFallbackErc20();
        tok.mint(address(account), 10 ether);
        assertEq(account.tokenDailyLimit(address(tok)), 0);

        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(tok), 0, 1 ether)
        );
        account.execute(
            address(tok), 0, abi.encodeWithSelector(PermissiveFallbackErc20.approve.selector, recipient, 1 ether)
        );

        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(tok), 0, 1 ether)
        );
        account.execute(
            address(tok),
            0,
            abi.encodeWithSelector(PermissiveFallbackErc20.transferFrom.selector, address(account), recipient, 1 ether)
        );
    }

    function test_P10C03_nonBoolFallbackDoesNotRevertTokenTransferOrApprove() public {
        NonBoolFallbackErc20 tok = new NonBoolFallbackErc20();
        tok.mint(address(account), 10 ether);

        // Raise token daily limit to 5 ether and wait securityDelay
        asEP();
        account.setTokenDailyLimit(address(tok), 5 ether);
        vm.warp(block.timestamp + account.securityDelay());
        assertEq(account.tokenDailyLimit(address(tok)), 5 ether);

        // Must NOT revert in _reportsErc721's abi.decode(ret, (bool))
        asEP();
        account.execute(
            address(tok), 0, abi.encodeWithSelector(NonBoolFallbackErc20.approve.selector, recipient, 1 ether)
        );
        assertEq(tok.allowance(address(account), recipient), 1 ether);
        assertEq(account.tokenSpentToday(address(tok)), 1 ether);

        asEP();
        account.execute(
            address(tok), 0, abi.encodeWithSelector(NonBoolFallbackErc20.transfer.selector, recipient, 2 ether)
        );
        assertEq(tok.balanceOf(recipient), 2 ether);
        assertEq(account.tokenSpentToday(address(tok)), 3 ether);
    }

    // ---------------------------------------------------------------- Area 4: Reentrancy check

    function test_reentrancyBlockedOnExecute() public {
        ReentrantTarget rt = new ReentrantTarget(account);
        vm.deal(address(account), 1 ether);
        asEP();
        account.execute(address(rt), 100, "");
        assertFalse(rt.reentered());
        assertEq(account.spentToday(), 100);
    }
}
