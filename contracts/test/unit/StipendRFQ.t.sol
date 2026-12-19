// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {Stipend} from "../../src/Stipend.sol";
import {StipendRFQ} from "../../src/StipendRFQ.sol";
import {StipendTestBase} from "./StipendTestBase.sol";

/// @notice StipendRFQ (sealed-bid RFQ, spike) against Stipend and the token double, without an RPC.
///         Fork tests with the real cUSDCMock: test/fork/StipendRFQFork.t.sol.
contract StipendRFQTest is StipendTestBase {
    bytes4 internal constant INVALID_SIGNER = bytes4(keccak256("InvalidSigner(address)"));

    StipendRFQ internal rfq;
    uint256 internal allowanceId;

    address internal operator;
    uint256 internal operatorKey;
    address[3] internal s;
    uint256[3] internal sk;

    function setUp() public virtual override {
        super.setUp();
        (operator, operatorKey) = makeAddrAndKey("rfq-operator");
        (s[0], sk[0]) = makeAddrAndKey("seller0");
        (s[1], sk[1]) = makeAddrAndKey("seller1");
        (s[2], sk[2]) = makeAddrAndKey("seller2");

        vm.prank(owner);
        rfq = new StipendRFQ(stipend, operator);
        allowanceId = _createFor(50e6, 200e6, 10, false);

        address[] memory list = new address[](3);
        (list[0], list[1], list[2]) = (s[0], s[1], s[2]);
        vm.prank(owner);
        rfq.setSellers(list, true);
    }

    // -- helpers ------------------------------------------------------------------------------------------------------

    function _createFor(uint64 perTx, uint64 period, uint16 maxPayments, bool tripwire) internal returns (uint256 id) {
        id = _createFull(owner, address(rfq), perTx, period, DAY, uint48(block.timestamp + 30 days), maxPayments);
        vm.startPrank(owner);
        if (tripwire) stipend.setTripwire(id, true);
        rfq.bindAllowance(id);
        vm.stopPrank();
    }

    function _sellers(uint256 n) internal view returns (address[] memory list) {
        list = new address[](n);
        for (uint256 i = 0; i < n; ++i) {
            list[i] = s[i];
        }
    }

    function _open(uint256 n, StipendRFQ.Pricing pricing) internal returns (uint256 rfqId) {
        vm.prank(operator);
        rfqId = rfq.openRfq(_sellers(n), uint48(block.timestamp + 1 hours), pricing, keccak256("spec"));
    }

    function _quote(uint256 rfqId, uint256 i, uint64 price) internal {
        (externalEuint64 h, bytes memory proof) = encryptUint64(price, address(rfq), s[i]);
        vm.prank(s[i]);
        rfq.submitQuote(rfqId, h, proof);
    }

    function _settle(uint256 rfqId) internal returns (euint64 received) {
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        received = rfq.settle(rfqId);
    }

    /// @dev Open, quote (a price of type(uint64).max means "no quote"), settle.
    function _run(StipendRFQ.Pricing pricing, uint64[] memory quotes) internal returns (uint256 rfqId) {
        rfqId = _open(quotes.length, pricing);
        for (uint256 i = 0; i < quotes.length; ++i) {
            if (quotes[i] != type(uint64).max) _quote(rfqId, i, quotes[i]);
        }
        _settle(rfqId);
    }

    function _q3(uint64 a, uint64 b, uint64 c) internal pure returns (uint64[] memory q) {
        q = new uint64[](3);
        (q[0], q[1], q[2]) = (a, b, c);
    }

    function _q2(uint64 a, uint64 b) internal pure returns (uint64[] memory q) {
        q = new uint64[](2);
        (q[0], q[1]) = (a, b);
    }

    function _enc(uint256 rfqId)
        internal
        view
        returns (euint64[] memory quotes, euint64 received, ebool[] memory isWinner, euint64[] memory payouts)
    {
        return rfq.getEncryptedRfq(rfqId);
    }

    /// @dev Each seller decrypts its own payout (token context); the owner decrypts the receipt, the winner flags and
    ///      Stipend's spending; the escrow ends where it started.
    function _assertOutcome(uint256 rfqId, int256 winner, uint64 paid, uint64 spentBefore) internal {
        _assertOutcome(rfqId, winner, paid, spentBefore, spentBefore);
    }

    function _assertOutcome(uint256 rfqId, int256 winner, uint64 paid, uint64 spentBefore, uint64 lifetimeBefore)
        internal
    {
        (, euint64 received, ebool[] memory isWinner, euint64[] memory payouts) = _enc(rfqId);
        for (uint256 i = 0; i < payouts.length; ++i) {
            if (euint64.unwrap(payouts[i]) == bytes32(0)) continue; // did not quote
            uint64 expected = int256(i) == winner ? paid : 0;
            assertEq(decrypt(payouts[i], address(token), sk[i]), expected, "seller decrypts its payout");
            assertEq(decrypt(isWinner[i], address(rfq), ownerKey), int256(i) == winner, "owner decrypts winner flag");
        }
        assertEq(decrypt(received, address(token), ownerKey), paid, "owner decrypts the escrow receipt");
        (,, euint64 spent, euint64 lifetime) = stipend.getEncryptedState(allowanceId);
        assertEq(decrypt(spent, address(stipend), ownerKey), spentBefore + paid, "owner: Stipend spentInPeriod");
        assertEq(decrypt(lifetime, address(stipend), ownerKey), lifetimeBefore + paid, "owner: Stipend lifetimeSpent");
        assertEq(_balance(address(rfq)), 0, "escrow keeps nothing");
    }

    // -- happy paths --------------------------------------------------------------------------------------------------

    function test_secondPrice_threeSellers_lowestWinsAndIsPaidTheSecondPrice() public {
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6));
        _assertOutcome(rfqId, 1, 25e6, 0);
        assertEq(_balance(owner), FUND - 25e6);
        assertEq(_balance(s[1]), 25e6);
        assertEq(_balance(s[0]) + _balance(s[2]), 0);
        assertEq(stipend.getAllowance(allowanceId).paymentsInPeriod, 1, "one Stipend payment slot");
        assertTrue(stipend.isInvoiceUsed(allowanceId, address(rfq), rfq.invoiceIdOf(rfqId)));
        (StipendRFQ.Status st,,,,,) = rfq.getRfq(rfqId);
        assertEq(uint8(st), uint8(StipendRFQ.Status.Settled));
    }

    function test_firstPrice_threeSellers_lowestWinsAndIsPaidItsQuote() public {
        uint256 rfqId = _run(StipendRFQ.Pricing.FirstPrice, _q3(30e6, 20e6, 25e6));
        _assertOutcome(rfqId, 1, 20e6, 0);
    }

    function test_everyWinnerPosition() public {
        uint256 a = _run(StipendRFQ.Pricing.SecondPrice, _q3(10e6, 20e6, 30e6));
        _assertOutcome(a, 0, 20e6, 0);
        uint256 b = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 40e6, 5e6));
        _assertOutcome(b, 2, 30e6, 20e6);
        uint256 c = _run(StipendRFQ.Pricing.FirstPrice, _q3(30e6, 40e6, 5e6));
        _assertOutcome(c, 2, 5e6, 50e6);
    }

    function test_tiesGoToTheLowerIndex() public {
        uint256 a = _run(StipendRFQ.Pricing.SecondPrice, _q3(20e6, 20e6, 30e6));
        _assertOutcome(a, 0, 20e6, 0);
        uint256 b = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 7e6, 7e6));
        _assertOutcome(b, 1, 7e6, 20e6);
        uint256 c = _run(StipendRFQ.Pricing.SecondPrice, _q3(9e6, 9e6, 9e6));
        _assertOutcome(c, 0, 9e6, 27e6);
    }

    function test_twoSellers() public {
        uint256 a = _run(StipendRFQ.Pricing.SecondPrice, _q2(12e6, 11e6));
        _assertOutcome(a, 1, 12e6, 0);
        uint256 b = _run(StipendRFQ.Pricing.FirstPrice, _q2(12e6, 11e6));
        _assertOutcome(b, 1, 11e6, 12e6);
    }

    function test_twoOfThreeQuoted_theSilentSellerGetsNoTransfer() public {
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q3(15e6, type(uint64).max, 14e6));
        _assertOutcome(rfqId, 2, 15e6, 0);
        (,, ebool[] memory w, euint64[] memory payouts) = _enc(rfqId);
        assertEq(euint64.unwrap(payouts[1]), bytes32(0));
        assertEq(ebool.unwrap(w[1]), bytes32(0));
        assertEq(euint64.unwrap(token.confidentialBalanceOf(s[1])), bytes32(0), "never touched");
    }

    function test_oneQuote_isPaidItsOwnQuoteEvenUnderSecondPrice() public {
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q3(type(uint64).max, 8e6, type(uint64).max));
        _assertOutcome(rfqId, 1, 8e6, 0);
    }

    function test_aSellerCanReplaceItsQuoteBeforeTheDeadline() public {
        uint256 rfqId = _open(3, StipendRFQ.Pricing.SecondPrice);
        _quote(rfqId, 0, 30e6);
        _quote(rfqId, 1, 20e6);
        _quote(rfqId, 2, 25e6);
        _quote(rfqId, 0, 10e6); // undercuts
        (,,, uint8 count,,) = rfq.getRfq(rfqId);
        assertEq(count, 3);
        _settle(rfqId);
        _assertOutcome(rfqId, 0, 20e6, 0);
    }

    // -- caps, tripwire, rate limit -----------------------------------------------------------------------------------

    function test_budgetBelowEveryQuote_everyoneGetsZero() public {
        _updateCaps(allowanceId, 10e6, 200e6);
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6));
        _assertOutcome(rfqId, 1, 0, 0); // the winner flag is still set; its payout is 0
        assertEq(_balance(owner), FUND);
        for (uint256 i = 0; i < 3; ++i) {
            assertEq(_balance(s[i]), 0);
        }
        assertEq(stipend.getAllowance(allowanceId).paymentsInPeriod, 1, "a refused settlement still uses a slot");
    }

    function test_periodBudgetBelowEveryQuote_everyoneGetsZero() public {
        _updateCaps(allowanceId, 100e6, 15e6);
        uint256 rfqId = _run(StipendRFQ.Pricing.FirstPrice, _q3(30e6, 20e6, 25e6));
        _assertOutcome(rfqId, 1, 0, 0);
    }

    /// @dev Vickrey refuses when p1 <= cap < p2; first price would have paid. Documented trade-off.
    function test_capBetweenTheTwoLowest_secondPriceRefusesFirstPricePays() public {
        _updateCaps(allowanceId, 22e6, 200e6);
        uint256 a = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6));
        _assertOutcome(a, 1, 0, 0);
        uint256 b = _run(StipendRFQ.Pricing.FirstPrice, _q3(30e6, 20e6, 25e6));
        _assertOutcome(b, 1, 20e6, 0);
    }

    function test_ownerShortOfFunds_everyoneGetsZero() public {
        _updateCaps(allowanceId, type(uint64).max, type(uint64).max);
        uint256 rfqId = _run(StipendRFQ.Pricing.FirstPrice, _q3(FUND + 1, FUND + 2, FUND + 3));
        _assertOutcome(rfqId, 0, 0, 0);
    }

    function test_tripwire_aRefusedSettlementLocksThePeriodForLaterRfqs() public {
        allowanceId = _createFor(50e6, 200e6, 10, true);
        uint256 a = _run(StipendRFQ.Pricing.SecondPrice, _q3(70e6, 60e6, 80e6)); // over the per-payment cap
        _assertOutcome(a, 1, 0, 0);
        (, ebool armed) = stipend.getTripwireState(allowanceId);
        assertFalse(decrypt(armed, address(stipend), ownerKey), "owner sees the wire tripped");

        uint256 b = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6)); // within the caps, but locked
        _assertOutcome(b, 1, 0, 0);

        vm.warp(block.timestamp + DAY);
        uint256 c = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6)); // new period re-arms
        _assertOutcome(c, 1, 25e6, 0);
        (, armed) = stipend.getTripwireState(allowanceId);
        assertTrue(decrypt(armed, address(stipend), ownerKey));
    }

    function test_tripwire_aPaidSettlementLeavesItArmed() public {
        allowanceId = _createFor(50e6, 200e6, 10, true);
        uint256 a = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6));
        _assertOutcome(a, 1, 25e6, 0);
        (, ebool armed) = stipend.getTripwireState(allowanceId);
        assertTrue(decrypt(armed, address(stipend), ownerKey));
    }

    function test_paymentLimit_settleRevertsAndTheRfqStaysOpen() public {
        allowanceId = _createFor(50e6, 200e6, 1, false);
        _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6));
        uint256 b = _open(2, StipendRFQ.Pricing.FirstPrice);
        _quote(b, 0, 5e6);
        _quote(b, 1, 6e6);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Stipend.PaymentLimitReached.selector, allowanceId, uint16(1)));
        rfq.settle(b);
        (StipendRFQ.Status st,,,,,) = rfq.getRfq(b);
        assertEq(uint8(st), uint8(StipendRFQ.Status.Open));
        vm.warp(block.timestamp + DAY);
        vm.prank(operator);
        rfq.settle(b);
        _assertOutcome(b, 0, 5e6, 0, 25e6);
    }

    function test_pausedAllowance_settleReverts() public {
        uint256 rfqId = _open(2, StipendRFQ.Pricing.FirstPrice);
        _quote(rfqId, 0, 5e6);
        vm.prank(owner);
        stipend.pause(allowanceId);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowancePaused.selector, allowanceId));
        rfq.settle(rfqId);
    }

    function test_allowlistOnWithOnlyTheEscrow_works() public {
        address[] memory m = new address[](1);
        m[0] = address(rfq);
        bool[] memory ok = new bool[](1);
        ok[0] = true;
        vm.startPrank(owner);
        stipend.setMerchants(allowanceId, m, ok);
        stipend.setAllowlistEnabled(allowanceId, true);
        vm.stopPrank();
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q2(3e6, 4e6));
        _assertOutcome(rfqId, 0, 4e6, 0);
    }

    // -- escrow accounting --------------------------------------------------------------------------------------------

    function test_escrow_aPrefundedEscrowStillForwardsOnlyWhatThisRfqReceived() public {
        _fund(outsider, 77e6);
        euint64 bal = token.confidentialBalanceOf(outsider);
        vm.prank(outsider);
        token.confidentialTransfer(address(rfq), bal);
        assertEq(_balance(address(rfq)), 77e6);

        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6));
        (,,, euint64[] memory payouts) = _enc(rfqId);
        assertEq(decrypt(payouts[1], address(token), sk[1]), 25e6);
        assertEq(_balance(address(rfq)), 77e6, "the pre-funded balance is untouched");
    }

    function testFuzz_winnerAndPayouts(uint64 q0, uint64 q1, uint64 q2, uint64 cap, bool second) public {
        q0 = uint64(bound(q0, 0, 300e6));
        q1 = uint64(bound(q1, 0, 300e6));
        q2 = uint64(bound(q2, 0, 300e6));
        cap = uint64(bound(cap, 0, 300e6));
        _fund(owner, 1_000e6);
        _updateCaps(allowanceId, cap, type(uint64).max);

        uint256 w = q0 <= q1 && q0 <= q2 ? 0 : (q1 <= q2 ? 1 : 2);
        uint64[3] memory sorted = [q0, q1, q2];
        for (uint256 i = 0; i < 3; ++i) {
            for (uint256 j = i + 1; j < 3; ++j) {
                if (sorted[j] < sorted[i]) (sorted[i], sorted[j]) = (sorted[j], sorted[i]);
            }
        }
        uint64 price = second ? sorted[1] : sorted[0];
        uint64 paid = price <= cap ? price : 0;

        uint256 rfqId = _run(second ? StipendRFQ.Pricing.SecondPrice : StipendRFQ.Pricing.FirstPrice, _q3(q0, q1, q2));
        _assertOutcome(rfqId, int256(w), paid, 0);
    }

    // -- who learns what ----------------------------------------------------------------------------------------------

    function test_acl_nobodyButItsSellerCanDecryptAQuote() public {
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6));
        (euint64[] memory quotes, euint64 received, ebool[] memory w, euint64[] memory payouts) = _enc(rfqId);
        for (uint256 i = 0; i < 3; ++i) {
            assertTrue(_persist(quotes[i], s[i]), "own quote");
            assertTrue(_persist(quotes[i], address(rfq)));
            assertFalse(_persist(quotes[i], owner), "owner");
            assertFalse(_persist(quotes[i], operator), "operator");
            assertFalse(_persist(quotes[i], address(stipend)), "stipend");
            assertFalse(_persist(quotes[i], address(token)), "token");
            _assertRefused(quotes[i], address(rfq), ownerKey, "owner on a quote");
            _assertRefused(quotes[i], address(rfq), operatorKey, "operator on a quote");
            _assertRefused(quotes[i], address(rfq), outsiderKey, "outsider on a quote");
            for (uint256 j = 0; j < 3; ++j) {
                if (j != i) _assertRefused(quotes[i], address(rfq), sk[j], "another seller on a quote");
            }
            assertEq(decrypt(quotes[i], address(rfq), sk[i]), [uint64(30e6), 20e6, 25e6][i], "seller reads own quote");
        }
        // The operator (the AI agent's key) learns nothing encrypted at all.
        _assertRefused(received, address(token), operatorKey, "operator on the receipt");
        _assertRefused(payouts[1], address(token), operatorKey, "operator on the winner's payout");
        assertFalse(_persist(received, operator));
        // Losers and outsiders: neither the receipt nor the flags nor another seller's payout.
        _assertRefused(received, address(token), sk[0], "loser on the receipt");
        _assertRefused(payouts[1], address(token), sk[0], "loser on the winner's payout");
        _assertRefused(payouts[1], address(token), outsiderKey, "outsider on the payout");
        for (uint256 i = 0; i < 3; ++i) {
            assertFalse(IACLLike(acl).persistAllowed(ebool.unwrap(w[i]), s[i]), "a seller never gets a flag");
            assertFalse(IACLLike(acl).persistAllowed(ebool.unwrap(w[i]), operator), "operator never gets a flag");
        }
    }

    function test_acl_stipendViewersSeeTheEscrowReceipt() public {
        vm.prank(owner);
        stipend.addViewer(allowanceId, viewer);
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, _q3(30e6, 20e6, 25e6));
        (, euint64 received,,) = _enc(rfqId);
        assertEq(decrypt(received, address(token), viewerKey), 25e6);
    }

    /// @dev The public cannot tell who won from the cost: same HCU whoever wins and whether the cap refused.
    function test_hcu_isTheSameWhoeverWinsAndWhetherRefused() public {
        uint256 ref;
        uint256 refDepth;
        uint64[3][4] memory cases = [
            [uint64(10e6), 20e6, 30e6],
            [uint64(30e6), 10e6, 20e6],
            [uint64(30e6), 20e6, 10e6],
            [uint64(90e6), 80e6, 70e6] // refused by the per-payment cap
        ];
        // Warm every seller's balance so the first-receipt trivial zero does not differ between runs.
        _run(StipendRFQ.Pricing.SecondPrice, _q3(1, 1, 1));
        for (uint256 c = 0; c < 4; ++c) {
            uint256 rfqId = _open(3, StipendRFQ.Pricing.SecondPrice);
            for (uint256 i = 0; i < 3; ++i) {
                _quote(rfqId, i, cases[c][i]);
            }
            vm.warp(block.timestamp + 1 hours);
            resetHCU();
            vm.prank(operator);
            rfq.settle(rfqId);
            FhevmHCUMeter memory m = lastHCU();
            if (c == 0) (ref, refDepth) = (m.transaction, m.maxHandle);
            assertEq(m.transaction, ref, "HCU tx");
            assertEq(m.maxHandle, refDepth, "HCU depth");
        }
    }

    // -- public rules -------------------------------------------------------------------------------------------------

    function test_rules_open() public {
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwnerOrOperator.selector, outsider));
        rfq.openRfq(_sellers(2), uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);

        vm.startPrank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidSellerCount.selector, 1));
        rfq.openRfq(_sellers(1), uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);
        address[] memory four = new address[](4);
        (four[0], four[1], four[2], four[3]) = (s[0], s[1], s[2], outsider);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidSellerCount.selector, 4));
        rfq.openRfq(four, uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);
        address[] memory two = new address[](2);
        (two[0], two[1]) = (s[0], outsider);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.SellerNotApproved.selector, outsider));
        rfq.openRfq(two, uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);
        (two[0], two[1]) = (s[0], s[0]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.DuplicateSeller.selector, s[0]));
        rfq.openRfq(two, uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidDeadline.selector, uint48(block.timestamp)));
        rfq.openRfq(_sellers(2), uint48(block.timestamp), StipendRFQ.Pricing.FirstPrice, 0);
        vm.stopPrank();

        // The operator (and the owner) can never be invited, even if the owner approved them.
        address[] memory self = new address[](2);
        (self[0], self[1]) = (operator, owner);
        vm.prank(owner);
        rfq.setSellers(self, true);
        (two[0], two[1]) = (s[0], operator);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidSeller.selector, operator));
        rfq.openRfq(two, uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);
        (two[0], two[1]) = (owner, s[0]);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidSeller.selector, owner));
        rfq.openRfq(two, uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);

        vm.prank(owner); // the owner may open too
        rfq.openRfq(_sellers(2), uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);
    }

    function test_rules_submit() public {
        uint256 rfqId = _open(2, StipendRFQ.Pricing.SecondPrice);

        (externalEuint64 h, bytes memory proof) = encryptUint64(5e6, address(rfq), s[2]);
        vm.prank(s[2]); // approved, but not invited to this RFQ
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotASeller.selector, rfqId, s[2]));
        rfq.submitQuote(rfqId, h, proof);

        // Empty proof refused, even for a handle the seller holds.
        (h, proof) = encryptUint64(5e6, address(rfq), s[0]);
        vm.prank(s[0]);
        rfq.submitQuote(rfqId, h, proof);
        (euint64[] memory quotes,,,) = _enc(rfqId);
        vm.prank(s[0]);
        vm.expectRevert(StipendRFQ.EmptyProof.selector);
        rfq.submitQuote(rfqId, externalEuint64.wrap(euint64.unwrap(quotes[0])), "");

        // Seller 1 cannot replay seller 0's ciphertext and proof: the proof is bound to (this RFQ, seller 0), and
        // the input verifier recovers a signer that is not one of its coprocessor signers.
        vm.prank(s[1]);
        vm.expectPartialRevert(INVALID_SIGNER);
        rfq.submitQuote(rfqId, h, proof);

        // A proof made for another contract (Stipend) is refused too.
        (externalEuint64 h2, bytes memory proof2) = encryptUint64(5e6, address(stipend), s[1]);
        vm.prank(s[1]);
        vm.expectPartialRevert(INVALID_SIGNER);
        rfq.submitQuote(rfqId, h2, proof2);

        vm.warp(block.timestamp + 1 hours);
        (h, proof) = encryptUint64(5e6, address(rfq), s[1]);
        vm.prank(s[1]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.DeadlinePassed.selector, rfqId, uint48(block.timestamp)));
        rfq.submitQuote(rfqId, h, proof);
    }

    function test_rules_settle() public {
        uint256 rfqId = _open(2, StipendRFQ.Pricing.SecondPrice);
        vm.prank(operator);
        vm.expectRevert(
            abi.encodeWithSelector(StipendRFQ.DeadlineNotReached.selector, rfqId, uint48(block.timestamp + 1 hours))
        );
        rfq.settle(rfqId);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NoQuotes.selector, rfqId));
        rfq.settle(rfqId);

        uint256 b = _open(2, StipendRFQ.Pricing.SecondPrice);
        _quote(b, 0, 1e6);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(s[0]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwnerOrOperator.selector, s[0]));
        rfq.settle(b);
        vm.prank(owner);
        rfq.settle(b);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOpen.selector, b));
        rfq.settle(b);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOpen.selector, b));
        rfq.cancel(b);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.UnknownRfq.selector, 99));
        rfq.getRfq(99);
    }

    function test_rules_cancel() public {
        uint256 rfqId = _open(2, StipendRFQ.Pricing.SecondPrice);
        _quote(rfqId, 0, 1e6);
        vm.prank(operator);
        rfq.cancel(rfqId);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOpen.selector, rfqId));
        rfq.settle(rfqId);
        (externalEuint64 h, bytes memory proof) = encryptUint64(5e6, address(rfq), s[1]);
        vm.prank(s[1]);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOpen.selector, rfqId));
        rfq.submitQuote(rfqId, h, proof);
    }

    function test_rules_ownerOnlyAndBinding() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwner.selector, operator));
        rfq.setOperator(operator);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwner.selector, operator));
        rfq.setSellers(_sellers(1), true);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwner.selector, operator));
        rfq.bindAllowance(allowanceId);

        // An allowance whose agent is not the RFQ contract, or that belongs to someone else, cannot be bound.
        uint256 other = _create(1e6, 1e6);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceMismatch.selector, other));
        rfq.bindAllowance(other);
        _fund(outsider, 10e6);
        uint256 foreign = _createFull(outsider, address(rfq), 1e6, 1e6, DAY, uint48(block.timestamp + 1 days), 1);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.AllowanceMismatch.selector, foreign));
        rfq.bindAllowance(foreign);

        address[] memory bad = new address[](1);
        bad[0] = address(stipend);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.InvalidSeller.selector, address(stipend)));
        rfq.setSellers(bad, true);

        vm.prank(owner);
        rfq.setOperator(address(0));
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(StipendRFQ.NotOwnerOrOperator.selector, operator));
        rfq.openRfq(_sellers(2), uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);
    }

    function test_rules_settleNeedsABoundAllowance() public {
        vm.prank(owner);
        StipendRFQ fresh = new StipendRFQ(stipend, operator);
        address[] memory list = _sellers(2);
        vm.prank(owner);
        fresh.setSellers(list, true);
        vm.prank(operator);
        uint256 rfqId = fresh.openRfq(list, uint48(block.timestamp + 1), StipendRFQ.Pricing.FirstPrice, 0);
        (externalEuint64 h, bytes memory proof) = encryptUint64(5e6, address(fresh), s[0]);
        vm.prank(s[0]);
        fresh.submitQuote(rfqId, h, proof);
        vm.warp(block.timestamp + 1);
        vm.prank(operator);
        vm.expectRevert(StipendRFQ.AllowanceNotBound.selector);
        fresh.settle(rfqId);
    }

    /// @dev Stipend refuses the RFQ contract as merchant only if it were Stipend itself; a direct `pay` by the
    ///      operator is refused because the agent is the RFQ contract.
    function test_rules_onlyTheRfqContractCanSpendTheAllowance() public {
        (externalEuint64 h, bytes memory proof) = encryptUint64(1e6, address(stipend), operator);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Stipend.NotAgent.selector, allowanceId, operator));
        stipend.pay(allowanceId, operator, h, proof, bytes32(0));
    }
}

interface IACLLike {
    function persistAllowed(bytes32 handle, address account) external view returns (bool);
}
