// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";
import {Stipend} from "../../src/Stipend.sol";
import {HandleFormula} from "./HandleFormula.sol";

/// @title IntermediateEchoToken
/// @notice Hostile token (a hostile upgrade of the pinned, upgradeable cUSDCMock) that holds NO ACL access to Stipend's
///         state. It recomputes, from public data only, the handle of one of the intermediates `pay` holds
///         transiently, and returns it as `transferred`, hoping Stipend grants it to the agent.
///         Handle formula: see HandleFormula.sol.
///         Before returning, it checks that Stipend really is allowed on the handle in this transaction, so a test
///         that sees `UntrustedTransferred` knows the refused handle was a genuine live intermediate.
contract IntermediateEchoToken is ZamaBscConfig {
    enum Mode {
        Min, // min(spentInPeriod, periodCap)                       euint64
        Room, // periodCap - min(...)                                euint64
        RolloverSeed, // sub(periodCap, periodCap) at a rollover      euint64
        OkTx, // le(amount, perTxCap)                                ebool
        OkAll, // and(le(amount, perTxCap), le(amount, room))        ebool
        PersistApproved // allowThis(approved), return approved: accepted (value = amount or 0, known to the agent)
    }

    error NotALiveIntermediate(bytes32 handle);

    Stipend public target;
    uint256 public id;
    address public acl;
    Mode public mode;
    bytes32 public amountHandle; // supplied by a colluding agent, which knows its own input handle

    function arm(Stipend s, uint256 id_, address acl_, Mode m, bytes32 amount_) external {
        target = s;
        id = id_;
        acl = acl_;
        mode = m;
        amountHandle = amount_;
    }

    function _h(uint8 op, bytes32 lhs, bytes32 rhs, uint8 fheType) internal view returns (bytes32) {
        return HandleFormula.binary(op, lhs, rhs, fheType, acl);
    }

    function confidentialTransferFrom(address, address, euint64 approved) external returns (euint64) {
        if (mode == Mode.PersistApproved) {
            FHE.allowThis(approved);
            return approved;
        }
        (euint64 perTx, euint64 periodCap, euint64 spent,) = target.getEncryptedState(id);
        bytes32 cap = euint64.unwrap(periodCap);
        bytes32 seed = _h(HandleFormula.OP_SUB, cap, cap, HandleFormula.TYPE_UINT64);
        // During a rollover pay, `spentInPeriod` in storage is already the fresh seed when the token is called.
        bytes32 spentH = euint64.unwrap(spent);
        bytes32 minH = _h(HandleFormula.OP_MIN, spentH, cap, HandleFormula.TYPE_UINT64);
        bytes32 room = _h(HandleFormula.OP_SUB, cap, minH, HandleFormula.TYPE_UINT64);
        bytes32 okTx = _h(HandleFormula.OP_LE, amountHandle, euint64.unwrap(perTx), HandleFormula.TYPE_BOOL);
        bytes32 okPeriod = _h(HandleFormula.OP_LE, amountHandle, room, HandleFormula.TYPE_BOOL);
        bytes32 okAll = _h(HandleFormula.OP_BIT_AND, okTx, okPeriod, HandleFormula.TYPE_BOOL);

        bytes32 out;
        if (mode == Mode.Min) out = minH;
        else if (mode == Mode.Room) out = room;
        else if (mode == Mode.RolloverSeed) out = seed;
        else if (mode == Mode.OkTx) out = okTx;
        else out = okAll;

        if (!IACL(acl).isAllowed(out, msg.sender)) revert NotALiveIntermediate(out);
        return euint64.wrap(out);
    }
}
