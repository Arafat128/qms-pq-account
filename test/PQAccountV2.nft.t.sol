// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {V2TestBase} from "./utils/V2TestBase.sol";
import {PQAccountV2} from "../src/PQAccountV2.sol";

/// @dev Minimal ERC-721 used only to show that NFT transferFrom/approve are not charged as ERC-20 amounts (C-13).
contract MockERC721 is IERC165 {
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => address) public getApproved;

    function mint(address to, uint256 tokenId) external {
        ownerOf[tokenId] = to;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == 0x80ac58cd;
    }

    function transferFrom(address from, address to, uint256 tokenId) external {
        require(ownerOf[tokenId] == from, "not owner");
        require(msg.sender == from || getApproved[tokenId] == msg.sender, "not allowed");
        ownerOf[tokenId] = to;
        getApproved[tokenId] = address(0);
    }

    function approve(address spender, uint256 tokenId) external {
        require(ownerOf[tokenId] == msg.sender, "not owner");
        getApproved[tokenId] = spender;
    }

    function safeTransferFrom(address from, address to, uint256 tokenId) external {
        require(ownerOf[tokenId] == from, "not owner");
        require(msg.sender == from || getApproved[tokenId] == msg.sender, "not allowed");
        ownerOf[tokenId] = to;
        getApproved[tokenId] = address(0);
    }
}

/// @dev ERC-20 that falsely reports ERC-721, documenting the accepted C-13 spoof.
contract SpoofNftErc20 is IERC165 {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    mapping(address => mapping(address => uint256)) public allowance;

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == 0x80ac58cd;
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
}

contract PQAccountV2NftTest is V2TestBase {
    MockERC721 internal nft;
    SpoofNftErc20 internal spoof;

    function setUp() public {
        setUpV2();
        nft = new MockERC721();
        nft.mint(address(account), 7);
        spoof = new SpoofNftErc20();
        spoof.mint(address(account), 5 ether);
    }

    function asEP() internal {
        vm.prank(address(ep));
    }

    function test_erc721TransferFromIsNotChargedAsTokenAmount() public {
        assertEq(account.tokenDailyLimit(address(nft)), 0);
        asEP();
        account.execute(
            address(nft), 0, abi.encodeWithSelector(MockERC721.transferFrom.selector, address(account), recipient, 7)
        );
        assertEq(nft.ownerOf(7), recipient);
        assertEq(account.tokenSpentToday(address(nft)), 0);
    }

    function test_erc721ApproveIsNotChargedAsTokenAmount() public {
        asEP();
        account.execute(address(nft), 0, abi.encodeWithSelector(MockERC721.approve.selector, recipient, 7));
        assertEq(nft.getApproved(7), recipient);
        assertEq(account.tokenSpentToday(address(nft)), 0);
    }

    function test_erc721SafeTransferFromStillWorks() public {
        asEP();
        account.execute(
            address(nft),
            0,
            abi.encodeWithSelector(MockERC721.safeTransferFrom.selector, address(account), recipient, 7)
        );
        assertEq(nft.ownerOf(7), recipient);
    }

    function test_erc20ThatClaimsErc721SkipsTheTokenCap() public {
        // Accepted C-13 trade-off applies only to colliding selectors (approve / transferFrom); transfer stays capped.
        asEP();
        account.execute(address(spoof), 0, abi.encodeWithSelector(SpoofNftErc20.approve.selector, recipient, 1 ether));
        assertEq(spoof.allowance(address(account), recipient), 1 ether);
        assertEq(account.tokenSpentToday(address(spoof)), 0);

        asEP();
        vm.expectRevert(
            abi.encodeWithSelector(PQAccountV2.TokenDailyLimitExceeded.selector, address(spoof), 0, 1 ether)
        );
        account.execute(address(spoof), 0, abi.encodeWithSelector(SpoofNftErc20.transfer.selector, recipient, 1 ether));
    }
}
