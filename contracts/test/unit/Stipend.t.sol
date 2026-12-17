// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {EncryptedInput} from "@fhevm/forge/LibEncryptedInput.sol";
import {IInputVerifier} from "@fhevm/forge/interfaces/IInputVerifier.sol";

import {StipendTestBase} from "./StipendTestBase.sol";
import {Stipend} from "../../src/Stipend.sol";
import {MockConfidentialToken} from "../mocks/MockConfidentialToken.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {Vm} from "forge-std/Vm.sol";

contract RejectsEther {
    receive() external payable {
        revert("no");
    }
}

/// @notice Every public rule of createAllowance, pay and the owner functions (contracts/README.md), on the in-memory stack with the token double. No RPC.
contract StipendTest is StipendTestBase {
    // =================================================================================================================
    // createAllowance
    // =================================================================================================================

    function test_create_ownerIsSenderAndFieldsStored() public {
        uint48 expiry = uint48(block.timestamp + 7 days);
        uint256 id = _createFull(owner, agent, 50e6, 120e6, DAY, expiry, 5);
        assertEq(id, 1);
        assertEq(stipend.nextAllowanceId(), 2);

        Stipend.AllowanceInfo memory info = stipend.getAllowance(id);
        assertEq(info.owner, owner, "owner is msg.sender");
        assertEq(info.agent, agent);
        assertEq(info.periodStart, block.timestamp);
        assertEq(info.expiry, expiry);
        assertEq(info.periodLength, DAY);
        assertEq(info.maxPaymentsPerPeriod, 5);
        assertEq(info.paymentsInPeriod, 0);
        assertFalse(info.paused || info.revoked || info.allowlistEnabled || info.periodElapsed);

        (euint64 perTx, euint64 period) = _caps(id);
        (euint64 spent, euint64 lifetime) = _spent(id);
        _assertDecrypts(perTx, address(stipend), ownerKey, 50e6, "perTx");
        _assertDecrypts(period, address(stipend), ownerKey, 120e6, "period");
        _assertDecrypts(spent, address(stipend), ownerKey, 0, "spent starts at 0");
        _assertDecrypts(lifetime, address(stipend), ownerKey, 0, "lifetime starts at 0");
    }

    function test_create_anyoneCanCreateAndOwnsOnlyTheirs() public {
        uint256 id1 = _create(1, 1);
        uint256 id2 = _createFull(outsider, agent, 1, 1, DAY, uint48(block.timestamp + 1 days), 1);
        assertEq(stipend.getAllowance(id1).owner, owner);
        assertEq(stipend.getAllowance(id2).owner, outsider);
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(Stipend.NotOwner.selector, id1, outsider));
        stipend.pause(id1);
    }

    function test_create_forwardsValueToAgentAsGas() public {
        vm.deal(owner, 1 ether);
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(1, 1, owner);
        uint256 before = agent.balance;
        vm.prank(owner);
        stipend.createAllowance{value: 0.01 ether}(agent, a, b, proof, DAY, uint48(block.timestamp + 1 days), 1);
        assertEq(agent.balance - before, 0.01 ether);
        assertEq(address(stipend).balance, 0, "nothing kept");
    }

    function test_create_revertsWhenAgentRejectsGas() public {
        address rejecting = address(new RejectsEther());
        vm.deal(owner, 1 ether);
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(1, 1, owner);
        vm.prank(owner);
        vm.expectRevert(Stipend.GasForwardFailed.selector);
        stipend.createAllowance{value: 1}(rejecting, a, b, proof, DAY, uint48(block.timestamp + 1 days), 1);
    }

    function test_create_rejectsBadParameters() public {
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(1, 1, owner);
        uint48 exp = uint48(block.timestamp + 1 days);
        vm.startPrank(owner);
        vm.expectRevert(Stipend.ZeroAddress.selector);
        stipend.createAllowance(address(0), a, b, proof, DAY, exp, 1);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidAgent.selector, owner));
        stipend.createAllowance(owner, a, b, proof, DAY, exp, 1);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidAgent.selector, address(stipend)));
        stipend.createAllowance(address(stipend), a, b, proof, DAY, exp, 1);
        vm.expectRevert(Stipend.InvalidPeriodLength.selector);
        stipend.createAllowance(agent, a, b, proof, 0, exp, 1);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidExpiry.selector, uint48(block.timestamp)));
        stipend.createAllowance(agent, a, b, proof, DAY, uint48(block.timestamp), 1);
        vm.expectRevert(Stipend.InvalidMaxPayments.selector);
        stipend.createAllowance(agent, a, b, proof, DAY, exp, 0);
        vm.stopPrank();
    }

    function test_create_capsMustBeEncryptedByTheOwner() public {
        // Caps encrypted by the AGENT (for this contract) cannot be submitted by the owner: the proof is bound to
        // the user who made it.
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(1, 1, agent);
        vm.prank(owner);
        vm.expectPartialRevert(IInputVerifier.InvalidSigner.selector);
        stipend.createAllowance(agent, a, b, proof, DAY, uint48(block.timestamp + 1 days), 1);
    }

    function test_create_capsMustBeEncryptedForThisContract() public {
        EncryptedInput memory e = encryptValues(tvUint64(1), tvUint64(1), address(token), owner);
        vm.prank(owner);
        vm.expectPartialRevert(IInputVerifier.InvalidSigner.selector);
        stipend.createAllowance(
            agent, e.externalEuint64At(0), e.externalEuint64At(1), e.inputProof(), DAY, uint48(block.timestamp + 1), 1
        );
    }

    function test_create_eventCarriesHandles() public {
        vm.deal(owner, 1 ether);
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(1, 2, owner);
        uint48 expiry = uint48(block.timestamp + 1 days);
        vm.recordLogs();
        vm.prank(owner);
        uint256 id = stipend.createAllowance{value: 7}(agent, a, b, proof, DAY, expiry, 3);
        (euint64 perTx, euint64 period) = _caps(id);
        assertEq(euint64.unwrap(perTx), externalEuint64.unwrap(a), "stored handle is the verified input");
        assertEq(euint64.unwrap(period), externalEuint64.unwrap(b));

        bytes32 sig =
            keccak256("AllowanceCreated(uint256,address,address,uint32,uint48,uint16,bytes32,bytes32,uint256)");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 found;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != address(stipend) || logs[i].topics[0] != sig) continue;
            found++;
            assertEq(uint256(logs[i].topics[1]), id, "id");
            assertEq(address(uint160(uint256(logs[i].topics[2]))), owner, "owner");
            assertEq(address(uint160(uint256(logs[i].topics[3]))), agent, "agent");
            (uint32 len, uint48 exp, uint16 maxP, bytes32 hPerTx, bytes32 hPeriod, uint256 gas) =
                abi.decode(logs[i].data, (uint32, uint48, uint16, bytes32, bytes32, uint256));
            assertEq(len, DAY);
            assertEq(exp, expiry);
            assertEq(maxP, 3);
            assertEq(hPerTx, euint64.unwrap(perTx), "event perTxCap handle");
            assertEq(hPeriod, euint64.unwrap(period), "event periodCap handle");
            assertEq(gas, 7, "gas forwarded");
        }
        assertEq(found, 1, "exactly one AllowanceCreated");
    }

    // =================================================================================================================
    // pay: encrypted rules (never revert)
    // =================================================================================================================

    function test_pay_inCapMovesFunds() public {
        uint256 id = _create(50e6, 120e6);
        euint64 t = _pay(id, 40e6);
        assertEq(plaintextOf(t), 40e6);
        assertEq(_balance(merchant), 40e6);
        assertEq(_balance(owner), FUND - 40e6);
        (euint64 spent, euint64 lifetime) = _spent(id);
        assertEq(plaintextOf(spent), 40e6);
        assertEq(plaintextOf(lifetime), 40e6);
    }

    function test_pay_overPerTxCapMovesZero() public {
        uint256 id = _create(50e6, 120e6);
        euint64 t = _pay(id, 50e6 + 1);
        assertEq(plaintextOf(t), 0);
        assertEq(_balance(owner), FUND);
        (euint64 spent,) = _spent(id);
        assertEq(plaintextOf(spent), 0);
    }

    function test_pay_exactlyPerTxCapPasses() public {
        uint256 id = _create(50e6, 120e6);
        assertEq(plaintextOf(_pay(id, 50e6)), 50e6);
    }

    function test_pay_overPeriodRoomMovesZeroAndExactRoomPasses() public {
        uint256 id = _create(50e6, 120e6);
        assertEq(plaintextOf(_pay(id, 50e6)), 50e6);
        assertEq(plaintextOf(_pay(id, 50e6)), 50e6); // 100 spent, room 20
        assertEq(plaintextOf(_pay(id, 21e6)), 0, "over room");
        assertEq(plaintextOf(_pay(id, 20e6)), 20e6, "exactly the room");
        assertEq(plaintextOf(_pay(id, 1)), 0, "budget exhausted");
        (euint64 spent, euint64 lifetime) = _spent(id);
        assertEq(plaintextOf(spent), 120e6);
        assertEq(plaintextOf(lifetime), 120e6);
        assertEq(_balance(merchant), 120e6);
    }

    function test_pay_zeroAmount() public {
        uint256 id = _create(50e6, 120e6);
        assertEq(plaintextOf(_pay(id, 0)), 0);
        assertEq(stipend.getAllowance(id).paymentsInPeriod, 1, "a zero payment still counts");
    }

    function test_pay_ownerShortOfFundsMovesZeroAndSpentUnchanged() public {
        uint256 id = _create(type(uint64).max, type(uint64).max);
        euint64 t = _pay(id, FUND + 1);
        assertEq(plaintextOf(t), 0, "token moved nothing");
        (euint64 spent, euint64 lifetime) = _spent(id);
        assertEq(plaintextOf(spent), 0, "spent adds what moved, not what was asked");
        assertEq(plaintextOf(lifetime), 0);
        assertEq(_balance(owner), FUND);
        // the whole balance still goes through
        assertEq(plaintextOf(_pay(id, FUND)), FUND);
        assertEq(_balance(owner), 0);
    }

    function test_pay_ownerWithNoBalanceAtAllMovesZero() public {
        uint256 id = _createFull(outsider, agent, 10, 10, DAY, uint48(block.timestamp + 1 days), 5);
        vm.prank(outsider);
        token.setOperator(address(stipend), uint48(block.timestamp + 1 days));
        assertEq(plaintextOf(_pay(id, 5)), 0);
        (euint64 spent,) = _spent(id);
        assertEq(plaintextOf(spent), 0);
    }

    // =================================================================================================================
    // pay: public rules (revert)
    // =================================================================================================================

    function test_pay_unknownAllowance() public {
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.UnknownAllowance.selector, 7));
        stipend.pay(7, merchant, h, proof, bytes32(0));
    }

    function test_pay_onlyAgent() public {
        uint256 id = _create(50e6, 120e6);
        address[3] memory others = [owner, merchant, outsider];
        for (uint256 i = 0; i < others.length; i++) {
            (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), others[i]);
            vm.prank(others[i]);
            vm.expectRevert(abi.encodeWithSelector(Stipend.NotAgent.selector, id, others[i]));
            stipend.pay(id, merchant, h, proof, bytes32(0));
        }
    }

    function test_pay_invalidMerchant() public {
        uint256 id = _create(50e6, 120e6);
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.startPrank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidMerchant.selector, address(0)));
        stipend.pay(id, address(0), h, proof, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidMerchant.selector, address(stipend)));
        stipend.pay(id, address(stipend), h, proof, bytes32(0));
        vm.stopPrank();
    }

    function test_pay_pausedThenUnpaused() public {
        uint256 id = _create(50e6, 120e6);
        vm.prank(owner);
        stipend.pause(id);
        assertTrue(stipend.getAllowance(id).paused);
        bytes32 inv = _nextInvoice();
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowancePaused.selector, id));
        stipend.pay(id, merchant, h, proof, inv);

        vm.prank(owner);
        stipend.unpause(id);
        assertEq(
            plaintextOf(_payTo(id, agent, merchant, 1, inv)),
            1,
            "same invoice usable: the reverted call did not consume it"
        );
    }

    function test_pause_unpause_stateErrors() public {
        uint256 id = _create(1, 1);
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowanceNotPaused.selector, id));
        stipend.unpause(id);
        stipend.pause(id);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowancePaused.selector, id));
        stipend.pause(id);
        vm.stopPrank();
    }

    function test_revoke_isTerminal() public {
        uint256 id = _create(50e6, 120e6);
        vm.prank(owner);
        stipend.revoke(id);
        assertTrue(stipend.getAllowance(id).revoked);

        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowanceRevoked.selector, id));
        stipend.pay(id, merchant, h, proof, bytes32(0));

        (externalEuint64 a, externalEuint64 b, bytes memory p2) = _encCaps(1, 1, owner);
        address[] memory ms = new address[](0);
        bool[] memory al = new bool[](0);
        vm.startPrank(owner);
        bytes memory revoked = abi.encodeWithSelector(Stipend.AllowanceRevoked.selector, id);
        vm.expectRevert(revoked);
        stipend.unpause(id);
        vm.expectRevert(revoked);
        stipend.pause(id);
        vm.expectRevert(revoked);
        stipend.revoke(id);
        vm.expectRevert(revoked);
        stipend.updateCaps(id, a, b, p2);
        vm.expectRevert(revoked);
        stipend.setMerchants(id, ms, al);
        vm.expectRevert(revoked);
        stipend.setAllowlistEnabled(id, true);
        // Viewers can still be managed on a revoked allowance (auditing after the fact).
        stipend.addViewer(id, viewer);
        stipend.removeViewer(id, viewer);
        vm.stopPrank();
    }

    function test_pay_expiry() public {
        uint48 expiry = uint48(block.timestamp + 3 days);
        uint256 id = _createFull(owner, agent, 50e6, 120e6, DAY, expiry, 10);
        vm.warp(expiry - 1);
        assertEq(plaintextOf(_pay(id, 1)), 1, "usable until the second before expiry");
        vm.warp(expiry);
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowanceExpired.selector, id, expiry));
        stipend.pay(id, merchant, h, proof, bytes32(0));
    }

    function test_pay_maxPaymentsPerPeriod_countsRefusedPaymentsAndResets() public {
        uint256 id = _createFull(owner, agent, 50e6, 120e6, DAY, uint48(block.timestamp + 30 days), 3);
        _pay(id, 1);
        _pay(id, 999e6); // refused under FHE (over the per-payment cap) but it is still an attempt
        _pay(id, 1);
        assertEq(stipend.getAllowance(id).paymentsInPeriod, 3);

        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.PaymentLimitReached.selector, id, uint16(3)));
        stipend.pay(id, merchant, h, proof, _nextInvoice());

        vm.warp(block.timestamp + DAY);
        _pay(id, 1);
        assertEq(stipend.getAllowance(id).paymentsInPeriod, 1, "reset in the new period");
    }

    function test_pay_allowlist() public {
        uint256 id = _create(50e6, 120e6);
        address[] memory ms = new address[](1);
        bool[] memory al = new bool[](1);
        ms[0] = merchant;
        al[0] = true;
        vm.startPrank(owner);
        stipend.setMerchants(id, ms, al);
        stipend.setAllowlistEnabled(id, true);
        vm.stopPrank();
        assertTrue(stipend.isMerchantAllowed(id, merchant));
        assertTrue(stipend.getAllowance(id).allowlistEnabled);

        assertEq(plaintextOf(_payTo(id, agent, merchant, 1, _nextInvoice())), 1);

        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.MerchantNotAllowed.selector, id, merchant2));
        stipend.pay(id, merchant2, h, proof, _nextInvoice());

        // Remove the merchant: refused too.
        al[0] = false;
        vm.prank(owner);
        stipend.setMerchants(id, ms, al);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.MerchantNotAllowed.selector, id, merchant));
        stipend.pay(id, merchant, h, proof, _nextInvoice());

        // Disable the allowlist: anyone.
        vm.prank(owner);
        stipend.setAllowlistEnabled(id, false);
        assertEq(plaintextOf(_payTo(id, agent, merchant2, 1, _nextInvoice())), 1);
    }

    function test_setMerchants_validation() public {
        uint256 id = _create(1, 1);
        address[] memory ms = new address[](2);
        bool[] memory al = new bool[](1);
        vm.startPrank(owner);
        vm.expectRevert(Stipend.LengthMismatch.selector);
        stipend.setMerchants(id, ms, al);
        address[] memory zero = new address[](1);
        vm.expectRevert(Stipend.ZeroAddress.selector);
        stipend.setMerchants(id, zero, al);
        vm.stopPrank();
    }

    function test_pay_invoiceReplay() public {
        uint256 id = _create(50e6, 120e6);
        bytes32 inv = keccak256("inv-1");
        _payTo(id, agent, merchant, 1, inv);
        assertTrue(stipend.isInvoiceUsed(id, merchant, inv));

        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvoiceAlreadyUsed.selector, id, merchant, inv));
        stipend.pay(id, merchant, h, proof, inv);

        // Scope is (allowance, merchant, invoiceId): another merchant's invoice with the same id is independent.
        assertEq(plaintextOf(_payTo(id, agent, merchant2, 1, inv)), 1);
    }

    function test_pay_refusedPaymentStillConsumesInvoice() public {
        uint256 id = _create(50e6, 120e6);
        bytes32 inv = keccak256("inv-2");
        assertEq(plaintextOf(_payTo(id, agent, merchant, 999e6, inv)), 0);
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvoiceAlreadyUsed.selector, id, merchant, inv));
        stipend.pay(id, merchant, h, proof, inv);
    }

    function test_pay_invoiceIsScopedPerAllowance_noCrossAllowanceGriefing() public {
        // A stranger who learns an invoice id (e.g. from the mempool) cannot burn it for the intended payer by paying
        // it first from an allowance of their own.
        (address agent2,) = makeAddrAndKey("agent2");
        uint256 strangers = _createFull(outsider, agent2, 1, 1, DAY, uint48(block.timestamp + 1 days), 5);
        vm.prank(outsider);
        token.setOperator(address(stipend), uint48(block.timestamp + 1 days));
        uint256 id = _create(50e6, 120e6);
        bytes32 inv = keccak256("merchant-invoice");
        _payTo(strangers, agent2, merchant, 0, inv);
        assertEq(plaintextOf(_payTo(id, agent, merchant, 7, inv)), 7);
    }

    function test_pay_requiresOperatorAndRevertDoesNotConsumeInvoice() public {
        uint256 id = _create(50e6, 120e6);
        vm.prank(owner);
        token.setOperator(address(stipend), 0);
        bytes32 inv = _nextInvoice();
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(MockConfidentialToken.ERC7984UnauthorizedSpender.selector, owner, address(stipend))
        );
        stipend.pay(id, merchant, h, proof, inv);
        assertFalse(stipend.isInvoiceUsed(id, merchant, inv));
        assertEq(stipend.getAllowance(id).paymentsInPeriod, 0);
    }

    function test_pay_amountMustBeEncryptedByTheAgentForThisContract() public {
        uint256 id = _create(50e6, 120e6);
        // made by the owner, sent by the agent
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), owner);
        vm.prank(agent);
        vm.expectPartialRevert(IInputVerifier.InvalidSigner.selector);
        stipend.pay(id, merchant, h, proof, bytes32(0));
        // made by the agent for another contract
        (h, proof) = encryptUint64(1, address(token), agent);
        vm.prank(agent);
        vm.expectPartialRevert(IInputVerifier.InvalidSigner.selector);
        stipend.pay(id, merchant, h, proof, bytes32(0));
    }

    function test_pay_emitsPayment() public {
        uint256 id = _create(50e6, 120e6);
        bytes32 inv = keccak256("evt");
        (externalEuint64 h, bytes memory proof) = encryptUint64(5, address(stipend), agent);
        vm.recordLogs();
        vm.prank(agent);
        euint64 t = stipend.pay(id, merchant, h, proof, inv);
        bytes32 sig = keccak256("Payment(uint256,address,bytes32,bytes32,uint16)");
        bool found;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == address(stipend) && logs[i].topics[0] == sig) {
                assertEq(uint256(logs[i].topics[1]), id);
                assertEq(address(uint160(uint256(logs[i].topics[2]))), merchant);
                assertEq(logs[i].topics[3], inv);
                (bytes32 handle, uint16 idx) = abi.decode(logs[i].data, (bytes32, uint16));
                assertEq(handle, euint64.unwrap(t));
                assertEq(idx, 1);
                found = true;
            }
        }
        assertTrue(found, "Payment event");
    }

    // =================================================================================================================
    // Periods
    // =================================================================================================================

    function test_period_rolloverRestoresBudgetAndKeepsLifetime() public {
        uint256 id = _create(100e6, 100e6);
        uint256 t0 = block.timestamp;
        assertEq(plaintextOf(_pay(id, 100e6)), 100e6);
        assertEq(plaintextOf(_pay(id, 1)), 0, "budget used");

        vm.warp(t0 + DAY - 1);
        assertEq(plaintextOf(_pay(id, 1)), 0, "still the same period");
        assertFalse(stipend.getAllowance(id).periodElapsed);

        vm.warp(t0 + DAY);
        assertTrue(stipend.getAllowance(id).periodElapsed, "view flags the stale period");
        assertEq(plaintextOf(_pay(id, 60e6)), 60e6, "new period");
        Stipend.AllowanceInfo memory info = stipend.getAllowance(id);
        assertEq(info.periodStart, t0 + DAY);
        assertEq(info.paymentsInPeriod, 1);
        (euint64 spent, euint64 lifetime) = _spent(id);
        assertEq(plaintextOf(spent), 60e6);
        assertEq(plaintextOf(lifetime), 160e6);
        assertTrue(euint64.unwrap(spent) != euint64.unwrap(lifetime), "split after the first reset");
    }

    function test_period_startIsAlignedToWholePeriods() public {
        uint256 id = _create(100e6, 100e6);
        uint256 t0 = block.timestamp;
        vm.warp(t0 + 5 * DAY / 2); // 2.5 periods later
        _pay(id, 1);
        assertEq(stipend.getAllowance(id).periodStart, t0 + 2 * DAY);
        vm.warp(t0 + 3 * DAY - 1);
        _pay(id, 1);
        assertEq(stipend.getAllowance(id).periodStart, t0 + 2 * DAY, "same period");
    }

    // =================================================================================================================
    // updateCaps
    // =================================================================================================================

    function test_updateCaps_keepsSpendingAndAppliesNewCaps() public {
        uint256 id = _create(50e6, 120e6);
        _pay(id, 50e6);
        _pay(id, 50e6);
        (euint64 spentBefore, euint64 lifetimeBefore) = _spent(id);

        _updateCaps(id, 80e6, 200e6);
        (euint64 spentAfter, euint64 lifetimeAfter) = _spent(id);
        assertEq(euint64.unwrap(spentAfter), euint64.unwrap(spentBefore), "spentInPeriod untouched");
        assertEq(euint64.unwrap(lifetimeAfter), euint64.unwrap(lifetimeBefore), "lifetimeSpent untouched");
        assertEq(plaintextOf(spentAfter), 100e6);

        (euint64 perTx, euint64 period) = _caps(id);
        _assertDecrypts(perTx, address(stipend), ownerKey, 80e6, "new perTx");
        _assertDecrypts(period, address(stipend), ownerKey, 200e6, "new period");
        assertEq(plaintextOf(_pay(id, 80e6)), 80e6, "new per-tx cap applies");
        assertEq(plaintextOf(_pay(id, 21e6)), 0, "room is 200 - 180 = 20");
        assertEq(plaintextOf(_pay(id, 20e6)), 20e6);
    }

    function test_updateCaps_periodCapLoweredBelowSpent_noUnderflow() public {
        uint256 id = _create(100e6, 120e6);
        _pay(id, 100e6);
        _updateCaps(id, 100e6, 50e6); // now spent (100) > periodCap (50)
        // A wrapping `periodCap - spent` would give ~2^64 of room. It must be 0.
        assertEq(plaintextOf(_pay(id, 1)), 0, "no room");
        assertEq(plaintextOf(_pay(id, 100e6)), 0, "no room");
        (euint64 spent,) = _spent(id);
        assertEq(plaintextOf(spent), 100e6);
        assertEq(_balance(merchant), 100e6);

        vm.warp(block.timestamp + DAY);
        assertEq(plaintextOf(_pay(id, 50e6)), 50e6, "next period uses the lowered cap");
        assertEq(plaintextOf(_pay(id, 1)), 0);
    }

    function test_updateCaps_periodCapLoweredToExactlySpent() public {
        uint256 id = _create(100e6, 120e6);
        _pay(id, 70e6);
        _updateCaps(id, 100e6, 70e6);
        assertEq(plaintextOf(_pay(id, 1)), 0);
        assertEq(plaintextOf(_pay(id, 0)), 0);
    }

    function test_updateCaps_onlyOwner() public {
        uint256 id = _create(1, 1);
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(1, 1, agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.NotOwner.selector, id, agent));
        stipend.updateCaps(id, a, b, proof);
    }

    // =================================================================================================================
    // Access control on management functions
    // =================================================================================================================

    function test_management_onlyOwner() public {
        uint256 id = _create(1, 1);
        address[] memory ms = new address[](0);
        bool[] memory al = new bool[](0);
        address[3] memory others = [agent, merchant, outsider];
        for (uint256 i = 0; i < others.length; i++) {
            bytes memory err = abi.encodeWithSelector(Stipend.NotOwner.selector, id, others[i]);
            vm.startPrank(others[i]);
            vm.expectRevert(err);
            stipend.setMerchants(id, ms, al);
            vm.expectRevert(err);
            stipend.setAllowlistEnabled(id, true);
            vm.expectRevert(err);
            stipend.pause(id);
            vm.expectRevert(err);
            stipend.unpause(id);
            vm.expectRevert(err);
            stipend.revoke(id);
            vm.expectRevert(err);
            stipend.addViewer(id, viewer);
            vm.expectRevert(err);
            stipend.removeViewer(id, viewer);
            vm.stopPrank();
        }
    }

    function test_management_unknownId() public {
        bytes memory err = abi.encodeWithSelector(Stipend.UnknownAllowance.selector, 42);
        vm.startPrank(owner);
        vm.expectRevert(err);
        stipend.pause(42);
        vm.expectRevert(err);
        stipend.addViewer(42, viewer);
        vm.stopPrank();
        vm.expectRevert(err);
        stipend.getAllowance(42);
        vm.expectRevert(err);
        stipend.getEncryptedState(42);
        vm.expectRevert(err);
        stipend.getViewers(42);
    }

    // =================================================================================================================
    // Viewers (list management; ACL effects are in StipendACL.t.sol)
    // =================================================================================================================

    function test_viewers_addRemoveAndLimits() public {
        uint256 id = _create(1, 1);
        address v2 = makeAddr("v2");
        address v3 = makeAddr("v3");
        address v4 = makeAddr("v4");
        vm.startPrank(owner);
        stipend.addViewer(id, viewer);
        stipend.addViewer(id, v2);
        stipend.addViewer(id, v3);
        vm.expectRevert(Stipend.TooManyViewers.selector);
        stipend.addViewer(id, v4);
        vm.expectRevert(abi.encodeWithSelector(Stipend.ViewerNotFound.selector, v4));
        stipend.removeViewer(id, v4);
        stipend.removeViewer(id, viewer);
        address[] memory vs = stipend.getViewers(id);
        assertEq(vs.length, 2);
        assertEq(vs[0], v3, "swap and pop");
        assertEq(vs[1], v2);
        vm.expectRevert(abi.encodeWithSelector(Stipend.ViewerAlreadyAdded.selector, v2));
        stipend.addViewer(id, v2);
        stipend.addViewer(id, v4);
        vm.stopPrank();
    }

    function test_viewers_invalid() public {
        uint256 id = _create(1, 1);
        vm.startPrank(owner);
        vm.expectRevert(Stipend.ZeroAddress.selector);
        stipend.addViewer(id, address(0));
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidViewer.selector, owner));
        stipend.addViewer(id, owner);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidViewer.selector, agent));
        stipend.addViewer(id, agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidViewer.selector, address(stipend)));
        stipend.addViewer(id, address(stipend));
        vm.expectRevert(abi.encodeWithSelector(Stipend.InvalidViewer.selector, address(token)));
        stipend.addViewer(id, address(token));
        vm.stopPrank();
    }

    function test_constructor_rejectsZeroToken() public {
        vm.expectRevert(Stipend.ZeroAddress.selector);
        new Stipend(IERC7984Legacy(address(0)));
    }
}
