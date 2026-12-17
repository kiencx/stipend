// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64} from "encrypted-types/EncryptedTypes.sol";

import {StipendTestBase} from "./StipendTestBase.sol";
import {StipendFaucet} from "../../src/StipendFaucet.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";

/// @notice StipendFaucet against the token double (the fork suite runs it against the real cUSDCMock).
contract StipendFaucetTest is StipendTestBase {
    uint256 internal constant AMOUNT = 100e6;
    StipendFaucet internal faucet;

    function setUp() public override {
        super.setUp();
        faucet = new StipendFaucet(IERC7984Legacy(address(token)), AMOUNT);
    }

    function test_claim_wrapsToCaller() public {
        vm.prank(outsider);
        faucet.claim();
        assertEq(_balance(outsider), AMOUNT);
        _assertDecrypts(token.confidentialBalanceOf(outsider), address(token), outsiderKey, uint64(AMOUNT), "balance");
        assertEq(usdc.balanceOf(address(faucet)), 0, "faucet keeps nothing");
        assertEq(usdc.allowance(address(faucet), address(token)), 0, "approval fully used");
        assertEq(faucet.nextClaimAt(outsider), block.timestamp + 1 days);
    }

    function test_claim_oncePerDayPerAddress() public {
        vm.prank(outsider);
        faucet.claim();
        uint256 next = block.timestamp + 1 days;
        vm.warp(next - 1);
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(StipendFaucet.TooSoon.selector, next));
        faucet.claim();
        // other addresses are independent
        vm.prank(merchant2);
        faucet.claim();
        vm.warp(next);
        vm.prank(outsider);
        faucet.claim();
        assertEq(_balance(outsider), 2 * AMOUNT);
    }

    function test_constructor_validation() public {
        vm.expectRevert(StipendFaucet.ZeroAddress.selector);
        new StipendFaucet(IERC7984Legacy(address(0)), AMOUNT);
        vm.expectRevert(StipendFaucet.InvalidAmount.selector);
        new StipendFaucet(IERC7984Legacy(address(token)), 0);
        assertEq(address(faucet.underlying()), address(usdc));
        assertEq(address(faucet.token()), address(token));
        assertEq(faucet.amount(), AMOUNT);
    }
}
