// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";

/// @title SpikePay (feasibility spike only, NOT the production Stipend contract)
/// @notice Exercises the non-custodial operator design (docs/fhevm-spike.md) against the real cUSDCMock on chain 97:
///         this contract is an ERC-7984 operator of `owner`, computes an approved amount under FHE, and pulls it with
///         `confidentialTransferFrom(owner, merchant, approved)`.
/// @dev Two payment paths:
///      - `pay`: the minimal path. Amount and cap arrive as two values under ONE input proof (assumption A5).
///      - `payFull`: the full pay() arithmetic (per-tx cap, period room, spent-in-period, lifetime), to size HCU (A4).
///      `payWithoutTokenAllow` omits `FHE.allowTransient(approved, token)` to observe the revert that A3 predicts.
contract SpikePay is ZamaBscConfig {
    IERC7984Legacy public immutable token;
    address public immutable owner;
    address public immutable agent;

    // Minimal path state.
    euint64 public spent;
    euint64 public lastTransferred;

    // Full path state (full pay() arithmetic).
    euint64 public perTxCap;
    euint64 public periodCap;
    euint64 public spentInPeriod;
    euint64 public lifetimeSpent;

    event Payment(address indexed merchant, euint64 transferred);

    error NotOwner();
    error NotAgent();

    constructor(IERC7984Legacy token_, address owner_, address agent_) {
        token = token_;
        owner = owner_;
        agent = agent_;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        _;
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Minimal path: amount + cap in one proof.
    // ---------------------------------------------------------------------------------------------------------------

    function pay(address merchant, externalEuint64 encAmount, externalEuint64 encCap, bytes calldata inputProof)
        external
        onlyAgent
        returns (euint64 transferred)
    {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        euint64 cap = FHE.fromExternal(encCap, inputProof);
        euint64 approved = FHE.select(FHE.le(amount, cap), amount, FHE.asEuint64(0));

        FHE.allowTransient(approved, address(token)); // A3: the token must be able to compute on `approved`
        transferred = token.confidentialTransferFrom(owner, merchant, approved);
        _record(merchant, transferred);
    }

    /// @dev Identical to `pay` but without the transient grant to the token. Expected to revert (A3).
    function payWithoutTokenAllow(
        address merchant,
        externalEuint64 encAmount,
        externalEuint64 encCap,
        bytes calldata inputProof
    ) external onlyAgent returns (euint64 transferred) {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        euint64 cap = FHE.fromExternal(encCap, inputProof);
        euint64 approved = FHE.select(FHE.le(amount, cap), amount, FHE.asEuint64(0));

        transferred = token.confidentialTransferFrom(owner, merchant, approved);
        _record(merchant, transferred);
    }

    function _record(address merchant, euint64 transferred) private {
        // A1: computing on `transferred` here only works if the token granted this contract (msg.sender) access.
        spent = FHE.add(spent, transferred);
        FHE.allowThis(spent);
        FHE.allow(spent, owner);

        lastTransferred = transferred;
        emit Payment(merchant, transferred);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Full path: the full pay() arithmetic, used to size HCU and gas.
    // ---------------------------------------------------------------------------------------------------------------

    /// @notice Owner sets both caps with ONE input proof carrying two euint64 values (A5, owner side).
    function setCaps(externalEuint64 encPerTx, externalEuint64 encPeriod, bytes calldata inputProof) external {
        if (msg.sender != owner) revert NotOwner();
        perTxCap = FHE.fromExternal(encPerTx, inputProof);
        periodCap = FHE.fromExternal(encPeriod, inputProof);
        spentInPeriod = FHE.asEuint64(0);
        lifetimeSpent = FHE.asEuint64(0);
        _keep(perTxCap);
        _keep(periodCap);
        _keep(spentInPeriod);
        _keep(lifetimeSpent);
    }

    function payFull(address merchant, externalEuint64 encAmount, bytes calldata inputProof)
        external
        onlyAgent
        returns (euint64 transferred)
    {
        euint64 amount = FHE.fromExternal(encAmount, inputProof);

        ebool okTx = FHE.le(amount, perTxCap);
        euint64 room =
            FHE.select(FHE.le(spentInPeriod, periodCap), FHE.sub(periodCap, spentInPeriod), FHE.asEuint64(0));
        ebool okPeriod = FHE.le(amount, room);
        euint64 approved = FHE.select(FHE.and(okTx, okPeriod), amount, FHE.asEuint64(0));

        FHE.allowTransient(approved, address(token));
        transferred = token.confidentialTransferFrom(owner, merchant, approved);

        spentInPeriod = FHE.add(spentInPeriod, transferred);
        lifetimeSpent = FHE.add(lifetimeSpent, transferred);
        _keep(spentInPeriod);
        _keep(lifetimeSpent);
        FHE.allow(transferred, agent);

        lastTransferred = transferred;
        emit Payment(merchant, transferred);
    }

    function _keep(euint64 v) private {
        FHE.allowThis(v);
        FHE.allow(v, owner);
    }
}
