// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

/// @dev Minimal ERC-20 used only to exercise PQAccountV2's per-token daily outflow caps.
contract MockERC20 {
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

    function increaseAllowance(address spender, uint256 added) external returns (bool) {
        allowance[msg.sender][spender] += added;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (from != msg.sender) allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Q-1 regression: ERC-20 transfer / transferFrom / approve must not bypass the daily outflow policy.
contract PQAccountV2Erc20LimitTest is V2TestBase {
    MockERC20 internal token;
    address internal other = makeAddr("other");

    function setUp() public {
        setUpV2();
        token = new MockERC20();
        token.mint(address(account), 1_000 ether);
    }

    function asEP() internal {
        vm.prank(address(ep));
    }

    function raiseTokenCap(uint256 cap) internal {
        asEP();
        account.setTokenDailyLimit(address(token), cap);
        vm.warp(block.timestamp + 48 hours);
        assertEq(account.tokenDailyLimit(address(token)), cap);
    }

    function transferData(address to, uint256 amount) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(MockERC20.transfer.selector, to, amount);
    }

    function approveData(address spender, uint256 amount) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(MockERC20.approve.selector, spender, amount);
    }

    function transferFromData(address from, address to, uint256 amount) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(MockERC20.transferFrom.selector, from, to, amount);
    }

    function test_defaultTokenCapIsZeroAndBlocksOutflow() public {
        assertEq(account.tokenDailyLimit(address(token)), 0);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(token), 0, 1 ether));
        account.execute(address(token), 0, transferData(recipient, 1 ether));
        assertEq(token.balanceOf(recipient), 0);
        assertEq(account.spentToday(), 0);
    }

    function test_transferWithinCapSucceedsAndOverCapReverts() public {
        raiseTokenCap(10 ether);
        asEP();
        account.execute(address(token), 0, transferData(recipient, 4 ether));
        assertEq(token.balanceOf(recipient), 4 ether);
        assertEq(account.tokenSpentToday(address(token)), 4 ether);
        assertEq(account.tokenRemainingToday(address(token)), 6 ether);
        // native daily limit is independent and untouched by a zero-value token call
        assertEq(account.spentToday(), 0);

        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(token), 10 ether, 11 ether)
        );
        account.execute(address(token), 0, transferData(recipient, 7 ether));
        assertEq(token.balanceOf(recipient), 4 ether);
        assertEq(account.tokenSpentToday(address(token)), 4 ether);
    }

    function test_approveAndTransferFromCountAgainstTheSameCap() public {
        raiseTokenCap(5 ether);
        asEP();
        account.execute(address(token), 0, approveData(other, 3 ether));
        assertEq(token.allowance(address(account), other), 3 ether);
        assertEq(account.tokenSpentToday(address(token)), 3 ether);

        asEP();
        account.execute(address(token), 0, transferFromData(address(account), recipient, 2 ether));
        assertEq(token.balanceOf(recipient), 2 ether);
        assertEq(account.tokenSpentToday(address(token)), 5 ether);

        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(token), 5 ether, 6 ether)
        );
        account.execute(address(token), 0, approveData(other, 1 ether));
    }

    function test_increaseAllowanceCountsAgainstTheCap() public {
        raiseTokenCap(2 ether);
        asEP();
        account.execute(
            address(token), 0, abi.encodeWithSelector(MockERC20.increaseAllowance.selector, other, 2 ether)
        );
        assertEq(account.tokenSpentToday(address(token)), 2 ether);
        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(token), 2 ether, 3 ether)
        );
        account.execute(
            address(token), 0, abi.encodeWithSelector(MockERC20.increaseAllowance.selector, other, 1 ether)
        );
    }

    function test_zeroAmountAndSelfTransferAreNotCharged() public {
        asEP();
        account.execute(address(token), 0, transferData(recipient, 0));
        asEP();
        account.execute(address(token), 0, approveData(other, 0));
        asEP();
        account.execute(address(token), 0, transferData(address(account), 1 ether));
        assertEq(account.tokenSpentToday(address(token)), 0);
        assertEq(token.balanceOf(address(account)), 1_000 ether);
    }

    function test_allowlistedRecipientBypassesTokenCap() public {
        asEP();
        account.setAllowlisted(recipient, true);
        vm.warp(block.timestamp + 48 hours);
        asEP();
        account.execute(address(token), 0, transferData(recipient, 50 ether));
        assertEq(token.balanceOf(recipient), 50 ether);
        assertEq(account.tokenSpentToday(address(token)), 0);
    }

    function test_raiseTokenCapObeysSecurityDelayAndLoweringIsImmediate() public {
        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.TokenDailyLimitIncreaseProposed(address(token), 8 ether, uint48(block.timestamp + 48 hours));
        account.setTokenDailyLimit(address(token), 8 ether);
        assertEq(account.tokenDailyLimit(address(token)), 0);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(token), 0, 1 ether));
        account.execute(address(token), 0, transferData(recipient, 1 ether));

        vm.warp(block.timestamp + 48 hours - 1);
        assertEq(account.tokenDailyLimit(address(token)), 0);
        vm.warp(block.timestamp + 1);
        assertEq(account.tokenDailyLimit(address(token)), 8 ether);
        asEP();
        account.execute(address(token), 0, transferData(recipient, 3 ether));
        assertEq(account.tokenSpentToday(address(token)), 3 ether);

        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.TokenDailyLimitChanged(address(token), 8 ether, 2 ether);
        account.setTokenDailyLimit(address(token), 2 ether);
        assertEq(account.tokenDailyLimit(address(token)), 2 ether);
        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(token), 2 ether, 3 ether + 1)
        );
        account.execute(address(token), 0, transferData(recipient, 1));
    }

    function test_loweringCancelsPendingTokenCapRaise() public {
        raiseTokenCap(4 ether);
        asEP();
        account.setTokenDailyLimit(address(token), 20 ether);
        asEP();
        vm.expectEmit(address(account));
        emit PQAccountV2.TokenDailyLimitIncreaseCancelled(address(token), 20 ether);
        account.setTokenDailyLimit(address(token), 1 ether);
        vm.warp(block.timestamp + 10 days);
        assertEq(account.tokenDailyLimit(address(token)), 1 ether);
        (uint256 pending, uint48 after_) = account.pendingTokenDailyLimit(address(token));
        assertEq(pending, 0);
        assertEq(after_, 0);
    }

    function test_cancelTokenDailyLimitIncrease() public {
        asEP();
        account.setTokenDailyLimit(address(token), 9 ether);
        asEP();
        account.cancelTokenDailyLimitIncrease(address(token));
        vm.warp(block.timestamp + 3 days);
        assertEq(account.tokenDailyLimit(address(token)), 0);
        asEP();
        vm.expectRevert(PQAccountV2.NothingPending.selector);
        account.cancelTokenDailyLimitIncrease(address(token));
    }

    function test_nativeDailyLimitStillAppliesAlongsideTokenCap() public {
        raiseTokenCap(10 ether);
        asEP();
        account.execute(recipient, 0.6 ether, "");
        asEP();
        account.execute(other, 0.4 ether, "");
        asEP();
        account.execute(address(token), 0, transferData(other, 1 ether));
        assertEq(account.spentToday(), 1 ether);
        assertEq(account.tokenSpentToday(address(token)), 1 ether);
        asEP();
        vm.expectRevert(abi.encodeWithSelector(PQAccountV2.DailyLimitExceeded.selector, 1 ether, 1 ether + 1));
        account.execute(recipient, 1, "");
    }

    function test_batchTokenOutflowIsAtomic() public {
        raiseTokenCap(5 ether);
        address[] memory dest = new address[](2);
        uint256[] memory value = new uint256[](2);
        bytes[] memory data = new bytes[](2);
        dest[0] = address(token);
        dest[1] = address(token);
        data[0] = transferData(recipient, 3 ether);
        data[1] = transferData(other, 3 ether);
        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(token), 5 ether, 6 ether)
        );
        account.executeBatch(dest, value, data);
        assertEq(token.balanceOf(recipient), 0);
        assertEq(token.balanceOf(other), 0);
        assertEq(account.tokenSpentToday(address(token)), 0);
    }

    function test_malformedErc20CalldataReverts() public {
        raiseTokenCap(10 ether);
        asEP();
        vm.expectRevert(PQAccountV2.InvalidErc20Calldata.selector);
        account.execute(address(token), 0, abi.encodePacked(MockERC20.transfer.selector, bytes32(uint256(uint160(recipient)))));

        bytes memory dirty = abi.encodeWithSelector(MockERC20.transfer.selector, recipient, 1 ether);
        dirty[4] = 0x01;
        asEP();
        vm.expectRevert(PQAccountV2.InvalidErc20Calldata.selector);
        account.execute(address(token), 0, dirty);
    }

    function test_tokenCapResetsNextUtcDay() public {
        raiseTokenCap(2 ether);
        asEP();
        account.execute(address(token), 0, transferData(recipient, 2 ether));
        assertEq(account.tokenRemainingToday(address(token)), 0);
        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        assertEq(account.tokenSpentToday(address(token)), 0);
        asEP();
        account.execute(address(token), 0, transferData(recipient, 2 ether));
        assertEq(token.balanceOf(recipient), 4 ether);
    }

    function test_setTokenDailyLimitRejectsForbiddenTokens() public {
        address[3] memory bad = [address(0), address(account), address(ep)];
        for (uint256 i = 0; i < 3; i++) {
            asEP();
            vm.expectRevert(abi.encodeWithSelector(PQAccountV2.ForbiddenTarget.selector, bad[i]));
            account.setTokenDailyLimit(bad[i], 1);
        }
    }

    function test_selfCallCanSetTokenDailyLimit() public {
        asEP();
        account.execute(address(account), 0, abi.encodeCall(PQAccountV2.setTokenDailyLimit, (address(token), 7 ether)));
        (uint256 pending, uint48 after_) = account.pendingTokenDailyLimit(address(token));
        assertEq(pending, 7 ether);
        assertEq(after_, uint48(block.timestamp + 48 hours));
    }
}
