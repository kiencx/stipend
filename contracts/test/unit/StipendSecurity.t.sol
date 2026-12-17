// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";
import {IFHEVMExecutor} from "@fhevm/forge/interfaces/IFHEVMExecutor.sol";

import {StipendTestBase} from "./StipendTestBase.sol";
import {Stipend} from "../../src/Stipend.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {MaliciousToken} from "../mocks/MaliciousToken.sol";
import {StipendUnguarded} from "../mocks/StipendUnguarded.sol";
import {StipendOldCheck} from "../mocks/StipendOldCheck.sol";
import {IntermediateEchoToken} from "../mocks/IntermediateEchoToken.sol";

/// @notice Attacks on the handle plumbing: a hostile token, empty-proof inputs, reentrancy.
contract StipendSecurityTest is StipendTestBase {
    // =================================================================================================================
    // Malicious token (decision 6): it returns another allowance's handle as `transferred`.
    // =================================================================================================================

    MaliciousToken internal evil;
    address internal attacker;
    address internal attackerAgent;
    uint256 internal attackerAgentKey;

    function _deployAgainstEvil(bool guarded) internal returns (Stipend s, uint256 victimId, uint256 attackerId) {
        evil = new MaliciousToken();
        s = guarded
            ? new Stipend(IERC7984Legacy(address(evil)))
            : Stipend(address(new StipendUnguarded(IERC7984Legacy(address(evil)))));
        evil.setTarget(s);
        attacker = makeAddr("attacker");
        (attackerAgent, attackerAgentKey) = makeAddrAndKey("attackerAgent");

        // Victim (owner) creates an allowance on the same Stipend; the attacker creates one of its own.
        Stipend saved = stipend;
        stipend = s; // the helpers encrypt for `stipend`
        victimId = _createFull(owner, agent, 50e6, 120e6, DAY, uint48(block.timestamp + 30 days), 10);
        attackerId = _createFull(attacker, attackerAgent, 1, 1, DAY, uint48(block.timestamp + 30 days), 10);
        stipend = saved;
    }

    function _attackerPays(Stipend s, uint256 attackerId) internal returns (euint64) {
        Stipend saved = stipend;
        stipend = s;
        euint64 t = _payTo(attackerId, attackerAgent, makeAddr("sink"), 1, _nextInvoice());
        stipend = saved;
        return t;
    }

    function test_maliciousToken_returningVictimsCapIsRefused() public {
        (Stipend s, uint256 victimId, uint256 attackerId) = _deployAgainstEvil(true);
        (, euint64 victimPeriodCap,,) = s.getEncryptedState(victimId);
        evil.setMode(MaliciousToken.Mode.ReturnHandle, euint64.unwrap(victimPeriodCap));

        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(s), attackerAgent);
        vm.prank(attackerAgent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.UntrustedTransferred.selector, euint64.unwrap(victimPeriodCap)));
        s.pay(attackerId, makeAddr("sink"), h, proof, bytes32(0));

        assertFalse(IACL(acl).persistAllowed(euint64.unwrap(victimPeriodCap), attackerAgent));
        _assertRefused(victimPeriodCap, address(s), attackerAgentKey, "attacker agent on victim cap");
    }

    function test_maliciousToken_returningVictimsSpentOrPerTxIsRefused() public {
        (Stipend s, uint256 victimId, uint256 attackerId) = _deployAgainstEvil(true);
        (euint64 perTx,, euint64 spent,) = s.getEncryptedState(victimId);
        bytes32[2] memory targets = [euint64.unwrap(perTx), euint64.unwrap(spent)];
        for (uint256 i = 0; i < 2; i++) {
            evil.setMode(MaliciousToken.Mode.ReturnHandle, targets[i]);
            (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(s), attackerAgent);
            vm.prank(attackerAgent);
            vm.expectRevert(abi.encodeWithSelector(Stipend.UntrustedTransferred.selector, targets[i]));
            s.pay(attackerId, makeAddr("sink"), h, proof, bytes32(i));
        }
    }

    function test_maliciousToken_returningUnusableOrZeroHandleIsRefused() public {
        (Stipend s,, uint256 attackerId) = _deployAgainstEvil(true);
        // A handle Stipend has no access to at all (the owner's balance on the honest token double).
        bytes32 foreign = euint64.unwrap(token.confidentialBalanceOf(owner));
        bytes32[2] memory targets = [foreign, bytes32(0)];
        for (uint256 i = 0; i < 2; i++) {
            evil.setMode(MaliciousToken.Mode.ReturnHandle, targets[i]);
            (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(s), attackerAgent);
            vm.prank(attackerAgent);
            vm.expectRevert(abi.encodeWithSelector(Stipend.UntrustedTransferred.selector, targets[i]));
            s.pay(attackerId, makeAddr("sink"), h, proof, bytes32(i));
        }
    }

    function test_maliciousToken_freshHandleStillAccepted() public {
        // Control: a handle the token holds persistently and Stipend only transiently (here `approved`, kept by the
        // token with allowThis as the real token keeps `transferred`) passes. Its value is what an honest receipt
        // would show the agent anyway (amount or 0).
        (Stipend s,, uint256 attackerId) = _deployAgainstEvil(true);
        evil.setMode(MaliciousToken.Mode.EchoApproved, bytes32(0));
        euint64 t = _attackerPays(s, attackerId);
        assertEq(plaintextOf(t), 1);
    }

    /// @dev Proves the test above fails for the right reason: without the check the attack works end to end and the
    ///      attacker's agent decrypts the victim's period cap.
    function test_maliciousToken_withoutGuardTheAttackerReadsTheVictimsCap() public {
        (Stipend s, uint256 victimId, uint256 attackerId) = _deployAgainstEvil(false);
        (, euint64 victimPeriodCap,,) = s.getEncryptedState(victimId);
        evil.setMode(MaliciousToken.Mode.ReturnHandle, euint64.unwrap(victimPeriodCap));
        _attackerPays(s, attackerId);
        assertTrue(IACL(acl).persistAllowed(euint64.unwrap(victimPeriodCap), attackerAgent), "leaked grant");
        _assertDecrypts(victimPeriodCap, address(s), attackerAgentKey, 120e6, "attacker reads victim cap");
    }

    function test_reentrancyFromTokenIsRefused() public {
        (Stipend s,, uint256 attackerId) = _deployAgainstEvil(true);
        evil.setMode(MaliciousToken.Mode.Reenter, bytes32(0));
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(s), attackerAgent);
        vm.prank(attackerAgent);
        vm.expectRevert(Stipend.Reentrancy.selector);
        s.pay(attackerId, makeAddr("sink"), h, proof, bytes32(0));
    }

    // =================================================================================================================
    // Review finding R1: a hostile token returns one of pay()'s TRANSIENT intermediates, recomputed from public data.
    // =================================================================================================================

    function _armIntermediate(Stipend s, IntermediateEchoToken t, IntermediateEchoToken.Mode m, uint64 amount)
        internal
        returns (uint256 id, externalEuint64 h, bytes memory proof)
    {
        Stipend saved = stipend;
        stipend = s;
        id = _createFull(owner, agent, 50e6, 120e6, DAY, uint48(block.timestamp + 30 days), 10);
        stipend = saved;
        vm.prank(owner);
        token.setOperator(address(s), uint48(block.timestamp + 30 days)); // unused by the hostile token
        vm.roll(block.number + 5);
        vm.warp(block.timestamp + 60);
        if (m == IntermediateEchoToken.Mode.RolloverSeed) vm.warp(block.timestamp + DAY);
        (h, proof) = encryptUint64(amount, address(s), agent);
        t.arm(s, id, getFhevmCoprocessorConfigOf(address(s)).acl, m, externalEuint64.unwrap(h));
    }

    function _intermediateIsRefused(IntermediateEchoToken.Mode m) internal {
        IntermediateEchoToken t = new IntermediateEchoToken();
        Stipend s = new Stipend(IERC7984Legacy(address(t)));
        (uint256 id, externalEuint64 h, bytes memory proof) = _armIntermediate(s, t, m, 1e6);
        vm.prank(agent);
        vm.expectPartialRevert(Stipend.UntrustedTransferred.selector);
        s.pay(id, merchant, h, proof, bytes32(0));
    }

    function test_R1_tokenReturningRoomIsRefused() public {
        _intermediateIsRefused(IntermediateEchoToken.Mode.Room);
    }

    function test_R1_tokenReturningMinIsRefused() public {
        _intermediateIsRefused(IntermediateEchoToken.Mode.Min);
    }

    function test_R1_tokenReturningRolloverSeedIsRefused() public {
        _intermediateIsRefused(IntermediateEchoToken.Mode.RolloverSeed);
    }

    function test_R1_tokenReturningOkTxBooleanIsRefused() public {
        _intermediateIsRefused(IntermediateEchoToken.Mode.OkTx);
    }

    function test_R1_tokenReturningCombinedBooleanIsRefused() public {
        _intermediateIsRefused(IntermediateEchoToken.Mode.OkAll);
    }

    function test_R1_tokenPersistingApprovedIsAcceptedAndRevealsOnlyTheReceiptValue() public {
        // The only handle Stipend shares with the token is `approved`. A token may keep it and return it; the agent
        // then sees amount-or-0, exactly what an honest receipt shows.
        IntermediateEchoToken t = new IntermediateEchoToken();
        Stipend s = new Stipend(IERC7984Legacy(address(t)));
        (uint256 id, externalEuint64 h, bytes memory proof) =
            _armIntermediate(s, t, IntermediateEchoToken.Mode.PersistApproved, 60e6); // over the 50 per-tx cap
        vm.prank(agent);
        euint64 r = s.pay(id, merchant, h, proof, bytes32(0));
        assertEq(this.decryptExternally(r, address(t), agentKey), 0, "agent learns only that it was refused");
    }

    /// @dev The regression tests above fail for the right reason: with the first version of the check, `room` was accepted and the
    ///      agent decrypted periodCap - spent (the whole 120 cap) through a context it controls.
    function test_R1_withOldCheckTheAgentReadsTheRoom() public {
        IntermediateEchoToken t = new IntermediateEchoToken();
        Stipend s = Stipend(address(new StipendOldCheck(IERC7984Legacy(address(t)))));
        (uint256 id, externalEuint64 h, bytes memory proof) =
            _armIntermediate(s, t, IntermediateEchoToken.Mode.Room, 1e6);
        vm.prank(agent);
        euint64 r = s.pay(id, merchant, h, proof, bytes32(0));
        address ctx = makeAddr("agentOwnedContext");
        vm.prank(agent);
        IACL(acl).allow(euint64.unwrap(r), ctx); // any allowed account may extend a grant
        assertEq(this.decryptExternally(r, ctx, agentKey), 120e6, "leaked periodCap - spent");
    }

    // =================================================================================================================
    // Empty proofs (decision 9). FHE.fromExternal with an empty proof accepts any handle msg.sender is allowed on.
    // Stipend takes no raw euint64 handles; every ciphertext enters through fromExternal.
    // =================================================================================================================

    uint48 internal constant LATER = 30 days;

    function test_emptyProof_zeroHandleMeansZeroCaps() public {
        vm.prank(owner);
        uint256 id = stipend.createAllowance(
            agent, externalEuint64.wrap(0), externalEuint64.wrap(0), "", DAY, uint48(block.timestamp + LATER), 5
        );
        (euint64 perTx, euint64 period) = _caps(id);
        _assertDecrypts(perTx, address(stipend), ownerKey, 0, "zero perTx");
        _assertDecrypts(period, address(stipend), ownerKey, 0, "zero period");
        assertEq(plaintextOf(_pay(id, 1)), 0, "nothing can be paid");
    }

    function test_emptyProof_handleTheCallerIsNotAllowedOnIsRefused() public {
        uint256 id = _create(50e6, 120e6);
        _pay(id, 1);
        bytes32 merchantBalance = euint64.unwrap(token.confidentialBalanceOf(merchant));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(FHE.SenderNotAllowedToUseHandle.selector, merchantBalance, owner));
        stipend.createAllowance(
            agent,
            externalEuint64.wrap(merchantBalance),
            externalEuint64.wrap(merchantBalance),
            "",
            DAY,
            uint48(block.timestamp + LATER),
            5
        );
    }

    function test_emptyProof_viewerCannotReuseAnotherAllowancesCaps() public {
        // A viewer of the owner's allowance is allowed on its caps, and so is Stipend. Reusing them as the caps of
        // the viewer's own allowance would let the viewer re-share them through Stipend (e.g. to its own viewers).
        uint256 id = _create(50e6, 120e6);
        vm.prank(owner);
        stipend.addViewer(id, viewer);
        (euint64 perTx, euint64 period) = _caps(id);
        (address agent2,) = makeAddrAndKey("agent2");
        vm.prank(viewer);
        vm.expectRevert(abi.encodeWithSelector(Stipend.HandleAlreadyHeld.selector, euint64.unwrap(perTx)));
        stipend.createAllowance(
            agent2,
            externalEuint64.wrap(euint64.unwrap(perTx)),
            externalEuint64.wrap(euint64.unwrap(period)),
            "",
            DAY,
            uint48(block.timestamp + LATER),
            5
        );
    }

    function test_emptyProof_ownerCannotRecycleHandlesInUpdateCaps() public {
        uint256 id = _create(50e6, 120e6);
        (euint64 perTx, euint64 period) = _caps(id);
        (, euint64 spent) = _spent(id);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Stipend.HandleAlreadyHeld.selector, euint64.unwrap(spent)));
        stipend.updateCaps(
            id, externalEuint64.wrap(euint64.unwrap(spent)), externalEuint64.wrap(euint64.unwrap(period)), ""
        );
        perTx; // silence
    }

    function test_emptyProof_handleStipendCannotUseIsRefusedByTheACL() public {
        // The owner is allowed on its own token balance; Stipend is not, so it cannot keep it as a cap.
        // The first FHE operation on it (the zero seed) is refused by the executor.
        bytes32 ownerBalance = euint64.unwrap(token.confidentialBalanceOf(owner));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(IFHEVMExecutor.ACLNotAllowed.selector, ownerBalance, address(stipend)));
        stipend.createAllowance(
            agent,
            externalEuint64.wrap(ownerBalance),
            externalEuint64.wrap(ownerBalance),
            "",
            DAY,
            uint48(block.timestamp + LATER),
            5
        );
    }

    function test_emptyProof_agentCannotPayWithHandlesItDoesNotOwn() public {
        uint256 id = _create(50e6, 120e6);
        (euint64 perTx,) = _caps(id);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(FHE.SenderNotAllowedToUseHandle.selector, euint64.unwrap(perTx), agent));
        stipend.pay(id, merchant, externalEuint64.wrap(euint64.unwrap(perTx)), "", bytes32(0));
    }

    function test_emptyProof_agentReusingItsOwnReceiptFailsInTheExecutor() public {
        uint256 id = _create(50e6, 120e6);
        euint64 receipt = _pay(id, 5e6);
        vm.roll(block.number + 1);
        // The agent is allowed on its receipt, Stipend only had transient access in the earlier transaction.
        vm.prank(agent);
        vm.expectPartialRevert(IFHEVMExecutor.ACLNotAllowed.selector);
        stipend.pay(id, merchant, externalEuint64.wrap(euint64.unwrap(receipt)), "", _nextInvoice());
    }

    function test_emptyProof_agentThatOwnsAnotherAllowanceCannotUseItsCapsAsAmount() public {
        uint256 id = _create(50e6, 120e6);
        // The agent is the owner of a second allowance: it is allowed on that allowance's caps, and so is Stipend.
        (address agent2,) = makeAddrAndKey("agent2");
        uint256 own = _createFull(agent, agent2, 9e6, 9e6, DAY, uint48(block.timestamp + LATER), 5);
        (euint64 ownPerTx,) = _caps(own);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.HandleAlreadyHeld.selector, euint64.unwrap(ownPerTx)));
        stipend.pay(id, merchant, externalEuint64.wrap(euint64.unwrap(ownPerTx)), "", bytes32(0));
    }

    function test_emptyProof_zeroAmountIsAZeroPayment() public {
        uint256 id = _create(50e6, 120e6);
        vm.prank(agent);
        euint64 t = stipend.pay(id, merchant, externalEuint64.wrap(0), "", bytes32(0));
        assertEq(plaintextOf(t), 0);
    }

    // =================================================================================================================
    // Proof binding
    // =================================================================================================================

    function test_proofReplayAcrossAllowancesIsRefused() public {
        // The same (handles, proof) submitted twice: the second allowance would share cap handles with the first.
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(1, 2, owner);
        vm.startPrank(owner);
        stipend.createAllowance(agent, a, b, proof, DAY, uint48(block.timestamp + LATER), 5);
        vm.expectRevert(abi.encodeWithSelector(Stipend.HandleAlreadyHeld.selector, externalEuint64.unwrap(a)));
        stipend.createAllowance(agent, a, b, proof, DAY, uint48(block.timestamp + LATER), 5);
        vm.stopPrank();
    }
}
