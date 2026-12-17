// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64} from "@fhevm/solidity/lib/FHE.sol";
import {IERC7984Legacy} from "./interfaces/IERC7984Legacy.sol";

/// @notice The mintable test ERC-20 behind cUSDCMock on chain 97 (USDCMock, 6 decimals; `mint` is open to anyone).
interface IMintableERC20 {
    function mint(address to, uint256 amount) external;
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @title StipendFaucet: test funds in one transaction
/// @notice Mints the test underlying to itself, approves the confidential wrapper and wraps the amount straight into
///         the caller's confidential balance. One fixed amount per address per rolling 24 hours.
/// @dev Testnet convenience only. The underlying's `mint` is open, so the per-address limit is a courtesy rather than
///      a control: anyone can mint and wrap directly or use many addresses. The faucet holds no funds between calls.
contract StipendFaucet {
    /// @notice Minimum time between two claims by the same address.
    uint256 public constant COOLDOWN = 1 days;

    IMintableERC20 public immutable underlying;
    IERC7984Legacy public immutable token;
    /// @notice Underlying units wrapped per claim (cUSDCMock has rate() == 1, so also confidential units).
    uint256 public immutable amount;

    mapping(address account => uint256) public nextClaimAt;

    event Claimed(address indexed account, uint256 amount, euint64 minted);

    error ZeroAddress();
    error InvalidAmount();
    error UnderlyingMismatch();
    error ApproveFailed();
    error TooSoon(uint256 nextClaimAt);

    constructor(IERC7984Legacy token_, uint256 amount_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        if (amount_ == 0 || amount_ % token_.rate() != 0) revert InvalidAmount();
        address u = token_.underlying();
        if (u == address(0)) revert UnderlyingMismatch();
        token = token_;
        underlying = IMintableERC20(u);
        amount = amount_;
    }

    /// @notice Wrap `amount` of test tokens into the caller's confidential balance.
    /// @return minted The encrypted amount minted to the caller. The token grants the recipient (`to`) persistent
    ///         access to it, so the caller can decrypt it with the token as the decryption context.
    function claim() external returns (euint64 minted) {
        uint256 next = nextClaimAt[msg.sender];
        if (block.timestamp < next) revert TooSoon(next);
        nextClaimAt[msg.sender] = block.timestamp + COOLDOWN;

        underlying.mint(address(this), amount);
        if (!underlying.approve(address(token), amount)) revert ApproveFailed();
        minted = token.wrap(msg.sender, amount);
        emit Claimed(msg.sender, amount, minted);
    }
}
