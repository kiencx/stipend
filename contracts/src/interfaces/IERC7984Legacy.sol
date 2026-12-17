// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";

/// @title IERC7984Legacy
/// @notice Minimal interface to the ERC-7984 confidential token that is deployed on BNB Smart Chain testnet
///         (cUSDCMock, proxy 0xbD875FBC6048461f703691793049Da082CeF9e78). The implementation behind it is the
///         OpenZeppelin Confidential Contracts 0.5.3 ERC7984 (ported as ERC7984Upgradeable) compiled against
///         fhevm-solidity 0.13.0. Its operator model is the older all-or-nothing one: `setOperator(address,uint48)`,
///         with no encrypted operator limit and no `memo` argument.
/// @dev Do not replace this with the ERC7984 interface from OpenZeppelin's master branch: that interface has changed
///      and no longer matches the deployed selectors. `euint64` is a user-defined value type over `bytes32`, so the
///      ABI selectors are the `bytes32` forms below.
interface IERC7984Legacy {
    /// selector 0xeb3155b5: confidentialTransferFrom(address,address,bytes32)
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64 transferred);

    /// selector 0xe064b9bb: confidentialTransferFrom(address,address,bytes32,bytes)
    function confidentialTransferFrom(address from, address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external
        returns (euint64 transferred);

    /// selector 0xd4febb96: setOperator(address,uint48). `operator` may move any amount of the caller's balance until `until` (Unix seconds).
    function setOperator(address operator, uint48 until) external;

    function isOperator(address holder, address spender) external view returns (bool);

    function confidentialBalanceOf(address account) external view returns (euint64);

    function confidentialTotalSupply() external view returns (euint64);

    /// selector 0xbf376c7a: wrap(address,uint256). Pulls `amount` of the underlying ERC-20 from the caller and mints to `to`.
    function wrap(address to, uint256 amount) external returns (euint64);

    function underlying() external view returns (address);

    function rate() external view returns (uint256);

    function decimals() external view returns (uint8);
}
