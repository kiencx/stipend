// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Open-mint ERC-20 standing in for USDCMock (6 decimals) in tests that run without an RPC.
contract MockUSDC {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function decimals() external pure returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @title MockConfidentialToken
/// @notice Test double of the cUSDCMock deployed on chain 97 (OpenZeppelin Confidential Contracts 0.5.3 ERC7984,
///         ported as ERC7984Upgradeable). It reproduces, for the functions Stipend and the faucet use, the deployed
///         token's checks, its order of FHE operations (so the handle derivation matches) and its ACL grants:
///         - `confidentialTransferFrom(from, to, euint64)`: requires `FHE.isAllowed(amount, msg.sender)`, then the
///           operator check, then `_update`, then `FHE.allowTransient(transferred, msg.sender)`.
///         - `_update`: tryDecrease on `from`, `transferred = select(success, amount, 0)`,
///           `balance[to] = add(balance[to], transferred)`, persistent grants to from, to and the token itself.
///         The token's pause, denylist, observers and upgradeability are not modelled; fork tests cover the real one.
contract MockConfidentialToken is ZamaBscConfig {
    MockUSDC public immutable underlying;
    mapping(address => euint64) private _balances;
    mapping(address => mapping(address => uint48)) private _operators;

    event ConfidentialTransfer(address indexed from, address indexed to, euint64 indexed amount);

    error ERC7984InvalidReceiver(address receiver);
    error ERC7984InvalidSender(address sender);
    error ERC7984UnauthorizedSpender(address holder, address spender);
    error ERC7984UnauthorizedUseOfEncryptedAmount(euint64 amount, address user);

    constructor(MockUSDC underlying_) {
        underlying = underlying_;
    }

    function rate() external pure returns (uint256) {
        return 1;
    }

    function decimals() external pure returns (uint8) {
        return 6;
    }

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function isOperator(address holder, address spender) public view returns (bool) {
        return holder == spender || block.timestamp <= _operators[holder][spender];
    }

    function setOperator(address operator, uint48 until) external {
        _operators[msg.sender][operator] = until;
    }

    function wrap(address to, uint256 amount) external returns (euint64 minted) {
        underlying.transferFrom(msg.sender, address(this), amount);
        minted = _update(address(0), to, FHE.asEuint64(uint64(amount)));
        FHE.allowTransient(minted, msg.sender);
    }

    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64 transferred) {
        require(FHE.isAllowed(amount, msg.sender), ERC7984UnauthorizedUseOfEncryptedAmount(amount, msg.sender));
        require(isOperator(from, msg.sender), ERC7984UnauthorizedSpender(from, msg.sender));
        require(from != address(0), ERC7984InvalidSender(address(0)));
        require(to != address(0), ERC7984InvalidReceiver(address(0)));
        transferred = _update(from, to, amount);
        FHE.allowTransient(transferred, msg.sender);
    }

    /// @dev ERC7984 0.5.3 `confidentialTransfer(address,euint64)` (selector 0x5bebed7e on the deployed token):
    ///      the caller must be allowed on `amount`; then `_update(msg.sender, to, amount)`. Used by StipendRFQ.
    ///      Test hook (off unless `setForwardHook` is called; never used by the Stipend suites): for transfers FROM
    ///      `hookFrom`, behave like a faulty or hostile token: move 0, revert, or call back into `hookTarget`.
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred) {
        require(FHE.isAllowed(amount, msg.sender), ERC7984UnauthorizedUseOfEncryptedAmount(amount, msg.sender));
        require(to != address(0), ERC7984InvalidReceiver(address(0)));
        if (hookFrom != address(0) && msg.sender == hookFrom) {
            if (hookMode == HookMode.Revert) revert ForwardFailed();
            if (hookMode == HookMode.MoveZero) amount = FHE.asEuint64(0);
            if (hookMode == HookMode.CallBack) {
                (bool ok, bytes memory ret) = hookTarget.call(hookData);
                hookCallSucceeded = ok;
                hookCallReturn = ret;
            }
        }
        transferred = _update(msg.sender, to, amount);
        FHE.allowTransient(transferred, msg.sender);
    }

    enum HookMode {
        None,
        MoveZero,
        Revert,
        CallBack
    }

    error ForwardFailed();

    HookMode public hookMode;
    address public hookFrom;
    address public hookTarget;
    bytes public hookData;
    bool public hookCallSucceeded;
    bytes public hookCallReturn;

    function setForwardHook(HookMode mode, address from, address target, bytes calldata data) external {
        hookMode = mode;
        hookFrom = from;
        hookTarget = target;
        hookData = data;
    }

    function _update(address from, address to, euint64 amount) private returns (euint64 transferred) {
        ebool success;
        if (from == address(0)) {
            success = FHE.asEbool(true); // total supply is not tracked
        } else {
            euint64 fromBalance = _balances[from];
            euint64 ptr;
            if (!FHE.isInitialized(fromBalance)) {
                success = FHE.eq(amount, 0);
                ptr = FHE.asEuint64(0);
            } else {
                success = FHE.ge(fromBalance, amount);
                ptr = FHE.select(success, FHE.sub(fromBalance, amount), fromBalance);
            }
            FHE.allowThis(ptr);
            FHE.allow(ptr, from);
            _balances[from] = ptr;
        }

        transferred = FHE.select(success, amount, FHE.asEuint64(0));

        euint64 toBalance = FHE.add(_balances[to], transferred);
        FHE.allowThis(toBalance);
        FHE.allow(toBalance, to);
        _balances[to] = toBalance;

        if (from != address(0)) FHE.allow(transferred, from);
        FHE.allow(transferred, to);
        FHE.allowThis(transferred);
        emit ConfidentialTransfer(from, to, transferred);
    }
}
