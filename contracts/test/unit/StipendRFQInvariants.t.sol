// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {Stipend} from "../../src/Stipend.sol";
import {StipendRFQ} from "../../src/StipendRFQ.sol";
import {StipendRFQTestBase, IACLLike} from "./StipendRFQTestBase.sol";

/// @notice Stateful property test of StipendRFQ (hardening phase 6). Each fuzz run drives a random sequence of
///         operations (open, quote, settle, double settle, cancel, revoke or re-approve a seller, rebind the
///         allowance, period rollover) against Stipend with a cleartext reference model, and checks the invariants
///         after every settlement attempt:
///   I1  one winner per settled RFQ                     I2  ties go to the lowest index
///   I3  forwarded == received, the escrow keeps 0      I4  no double settlement, one Stipend payment per settle
///   I5  no unauthorized allowance migration            I6  no payment to a revoked seller
///   I7  no operator decryption                         I8  no seller cross-decryption
///   I9  no accidental persistent ACL on quotes         I10 Stipend's caps hold (reference model)
///   I11 tripwire: a cap refusal locks the period       I12 a refused payment pays nobody (no delivery)
///   I13 Stipend's own accounting (spent, lifetime) matches the payments
/// @dev Runs under the base suites' permissive policy (quorum 1, operator may use second price) so that every
///      mode and k = 1 are exercised; the default policy is covered by StipendRFQEconomics.t.sol.
///      A handler-based forge invariant run would need the encryption cheats inside the handler; driving the
///      sequence from the test contract itself keeps the real FHEVM cheats and gives the same coverage.
contract StipendRFQInvariantsTest is StipendRFQTestBase {
    uint64 internal constant PER_TX = 30e6;
    uint64 internal constant PERIOD = 60e6;

    struct Ghost {
        uint256[] rfqs; // every RFQ opened
        uint256 settles;
        uint256 failedSettles;
        uint256 paidSettles;
        uint256 lifetimePaid; // on the CURRENT allowance
        bool tripwire;
    }

    Ghost internal g;
    mapping(uint256 rfqId => uint64[3]) internal quoteOf;
    mapping(uint256 rfqId => bool[3]) internal quoted;
    mapping(address seller => bool) internal approvedNow;
    mapping(address seller => uint256) internal toggles; // every approval change (the contract's seller epoch)
    mapping(uint256 rfqId => uint256[3]) internal togglesAtOpen;
    uint256 internal rng;

    function _next(uint256 mod) internal returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng % mod;
    }

    /// forge-config: default.fuzz.runs = 48
    function testFuzz_invariants_randomSequences(uint256 seed) public {
        rng = seed;
        g.tripwire = _next(2) == 1;
        allowanceId = _createFor(PER_TX, PERIOD, 100, g.tripwire);
        for (uint256 i = 0; i < 3; ++i) {
            approvedNow[s[i]] = true;
        }
        // Rounds: open 1 to 3 RFQs, quote (most sellers, some twice), maybe disrupt (revoke or re-approve a
        // seller, rebind, cancel), settle everything after the deadline, try a double settlement, maybe roll over.
        for (uint256 round = 0; round < 5; ++round) {
            uint256 first = g.rfqs.length;
            uint256 opens = 1 + _next(3);
            for (uint256 j = 0; j < opens; ++j) {
                _actOpen();
            }
            for (uint256 j = first; j < g.rfqs.length; ++j) {
                for (uint256 i = 0; i < 3; ++i) {
                    if (_next(10) < 8) _quoteAt(g.rfqs[j], i);
                    if (_next(10) == 0) _quoteAt(g.rfqs[j], i); // replacement
                }
            }
            uint256 d = _next(100);
            if (d < 20) _actToggleSeller();
            else if (d < 27) _actRebind();
            else if (d < 35) _actCancel();
            for (uint256 j = first; j < g.rfqs.length; ++j) {
                _settleIfOpen(g.rfqs[j]);
            }
            _actDoubleSettle();
            if (_next(3) == 0) _actRollover();
        }
        emit log_named_uint("settled", g.settles);
        emit log_named_uint("failed settle attempts (as the model predicted)", g.failedSettles);
        emit log_named_uint("paid settlements", g.paidSettles);
    }

    // -- actions ------------------------------------------------------------------------------------------------------

    function _actOpen() internal {
        uint256 n = 2 + _next(2);
        StipendRFQ.Pricing pricing = _next(2) == 0 ? StipendRFQ.Pricing.FirstPrice : StipendRFQ.Pricing.SecondPrice;
        for (uint256 i = 0; i < n; ++i) {
            if (!approvedNow[s[i]]) return; // open refuses unapproved sellers (tested elsewhere)
        }
        vm.prank(_next(2) == 0 ? operator : owner);
        try rfq.openRfq(
            _sellers(n),
            uint48(block.timestamp + 1 hours),
            uint48(block.timestamp + 1 hours + 2 days),
            pricing,
            keccak256("spec"),
            bytes32(0)
        ) returns (
            uint256 id
        ) {
            g.rfqs.push(id);
            for (uint256 i = 0; i < n; ++i) {
                togglesAtOpen[id][i] = toggles[s[i]];
            }
        } catch {} // e.g. the allowance expires before settleBy: open's rules are tested elsewhere
    }

    /// @dev Reference of the seller check: approved now and not re-approved since the RFQ opened (H-01).
    function _authorized(uint256 rfqId, uint256 i) internal view returns (bool) {
        return approvedNow[s[i]] && toggles[s[i]] == togglesAtOpen[rfqId][i];
    }

    function _pick() internal returns (bool found, uint256 rfqId) {
        if (g.rfqs.length == 0) return (false, 0);
        rfqId = g.rfqs[_next(g.rfqs.length)];
        found = true;
    }

    function _quoteAt(uint256 rfqId, uint256 i) internal {
        (StipendRFQ.Status st,, uint48 deadline,,, address[] memory sellers) = rfq.getRfq(rfqId);
        if (st != StipendRFQ.Status.Open || block.timestamp >= deadline || i >= sellers.length) return;
        if (!_authorized(rfqId, i)) return;
        (uint64 bindingEpoch,) = _binding(rfqId);
        if (bindingEpoch != rfq.bindingEpoch()) return; // quotes are refused after a rebind (tested elsewhere)
        // Prices around the caps (per payment 30, period 60); some zeros and some equal values for ties.
        uint256 r = _next(10);
        uint64 price = r == 0 ? 0 : r < 3 ? 10e6 : uint64(1 + _next(45e6));
        _quote(rfqId, i, price);
        quoteOf[rfqId][i] = price;
        quoted[rfqId][i] = true;
    }

    function _settleIfOpen(uint256 rfqId) internal {
        (StipendRFQ.Status st,, uint48 deadline,,,) = rfq.getRfq(rfqId);
        if (st != StipendRFQ.Status.Open) return;
        if (block.timestamp < deadline) vm.warp(deadline);
        _settleAndCheck(rfqId);
    }

    function _actDoubleSettle() internal {
        (bool found, uint256 rfqId) = _pick();
        if (!found) return;
        (StipendRFQ.Status st,,,,,) = rfq.getRfq(rfqId);
        if (st != StipendRFQ.Status.Settled) return;
        Stipend.AllowanceInfo memory before = stipend.getAllowance(allowanceId);
        vm.prank(owner);
        try rfq.settle(rfqId) {
            fail("I4: a settled RFQ settled again");
        } catch {}
        assertEq(stipend.getAllowance(allowanceId).paymentsInPeriod, before.paymentsInPeriod, "I4: no payment");
    }

    function _actCancel() internal {
        (bool found, uint256 rfqId) = _pick();
        if (!found) return;
        (StipendRFQ.Status st,,,,,) = rfq.getRfq(rfqId);
        if (st != StipendRFQ.Status.Open) return;
        vm.prank(owner);
        rfq.cancel(rfqId);
    }

    function _actToggleSeller() internal {
        address who = s[_next(3)];
        _toggle(who);
        if (_next(2) == 0) _toggle(who); // revoke then re-approve (or the reverse) while RFQs are open
    }

    function _toggle(address who) internal {
        address[] memory one = new address[](1);
        one[0] = who;
        approvedNow[who] = !approvedNow[who];
        ++toggles[who];
        vm.prank(owner);
        rfq.setSellers(one, approvedNow[who]);
    }

    function _actRebind() internal {
        uint256 oldId = allowanceId;
        (,, euint64 lifetimeOld) = _stipendState(oldId);
        allowanceId = _createFor(PER_TX, PERIOD, 100, g.tripwire);
        g.lifetimePaid = 0;
        // I5: RFQs opened on the old binding can never pay from either allowance.
        for (uint256 j = 0; j < g.rfqs.length; ++j) {
            (StipendRFQ.Status st,, uint48 deadline,,,) = rfq.getRfq(g.rfqs[j]);
            if (st != StipendRFQ.Status.Open) continue;
            if (block.timestamp < deadline) vm.warp(deadline);
            vm.prank(owner);
            try rfq.settle(g.rfqs[j]) {
                fail("I5: an RFQ settled on a replaced allowance binding");
            } catch {}
        }
        (,, euint64 lifetimeOldAfter) = _stipendState(oldId);
        assertEq(euint64.unwrap(lifetimeOldAfter), euint64.unwrap(lifetimeOld), "I5: old allowance untouched");
    }

    function _actRollover() internal {
        vm.warp(block.timestamp + DAY);
    }

    // -- settlement and invariants ------------------------------------------------------------------------------------

    struct Expect {
        uint256 k;
        uint256 winner;
        uint64 price;
        uint64 paid;
        bool capRefusal;
        bool mustRevert;
        uint16 paymentsBefore;
    }

    function _settleAndCheck(uint256 rfqId) internal {
        Expect memory e = _expect(rfqId);
        (, euint64 spentBefore, euint64 lifetimeBefore) = _stipendState(allowanceId);
        vm.prank(owner);
        try rfq.settle(rfqId) {
            assertFalse(e.mustRevert, "settled although a rule forbids it (I5/I6, quorum or window)");
        } catch {
            assertTrue(e.mustRevert, "settle reverted without a reason in the model");
            (StipendRFQ.Status st,,,,,) = rfq.getRfq(rfqId);
            assertEq(uint8(st), uint8(StipendRFQ.Status.Open), "a failed settle leaves the RFQ open");
            (, euint64 spentAfter, euint64 lifetimeAfter) = _stipendState(allowanceId);
            assertEq(euint64.unwrap(spentAfter), euint64.unwrap(spentBefore), "a failed settle pays nothing");
            assertEq(euint64.unwrap(lifetimeAfter), euint64.unwrap(lifetimeBefore), "a failed settle pays nothing");
            ++g.failedSettles;
            return;
        }
        ++g.settles;
        if (e.paid > 0) ++g.paidSettles;
        g.lifetimePaid += e.paid;
        _checkSettled(rfqId, e);
    }

    /// @dev Cleartext reference of what settle must do now (winner, price, Stipend's decision, or a revert).
    function _expect(uint256 rfqId) internal returns (Expect memory e) {
        (, StipendRFQ.Pricing pricing,, uint8 quoteCount,, address[] memory sellers) = rfq.getRfq(rfqId);
        (uint64 epoch, uint256 boundId) = _binding(rfqId);
        (, uint48 settleBy) = _window(rfqId);
        uint64[] memory q = new uint64[](quoteCount);
        bool revokedQuoter;
        uint64 best = type(uint64).max;
        for (uint256 i = 0; i < sellers.length; ++i) {
            if (!quoted[rfqId][i]) continue;
            if (!_authorized(rfqId, i)) revokedQuoter = true;
            q[e.k++] = quoteOf[rfqId][i];
            if (quoteOf[rfqId][i] < best) (best, e.winner) = (quoteOf[rfqId][i], i); // strict: lowest index wins ties
        }
        Stipend.AllowanceInfo memory info = stipend.getAllowance(allowanceId);
        e.paymentsBefore = info.periodElapsed ? 0 : info.paymentsInPeriod;
        e.mustRevert = e.k == 0 || revokedQuoter || epoch != rfq.bindingEpoch() || boundId != allowanceId
            || block.timestamp >= settleBy || e.paymentsBefore >= info.maxPaymentsPerPeriod
            || block.timestamp >= info.expiry;
        if (e.mustRevert) return e;

        e.price = _refPrice(q, pricing);
        if (e.price < 1) e.price = 1; // the price floor
        (uint64 spent, bool armed) = _stipendClear(allowanceId, info.periodElapsed);
        bool capsOk = e.price <= PER_TX && uint256(spent) + e.price <= PERIOD;
        e.capRefusal = !capsOk;
        e.paid = capsOk && armed ? e.price : 0;
    }

    function _refPrice(uint64[] memory q, StipendRFQ.Pricing pricing) internal pure returns (uint64) {
        uint256 k = q.length;
        if (k == 1) return q[0];
        // sort a copy
        for (uint256 i = 0; i < k; ++i) {
            for (uint256 j = i + 1; j < k; ++j) {
                if (q[j] < q[i]) (q[i], q[j]) = (q[j], q[i]);
            }
        }
        return pricing == StipendRFQ.Pricing.FirstPrice ? q[0] : q[1];
    }

    function _checkSettled(uint256 rfqId, Expect memory e) internal {
        (euint64[] memory quotes, euint64 received, ebool[] memory isWinner, euint64[] memory payouts) = _enc(rfqId);
        address ACLA = acl;
        uint64 recv = plaintextOf(received);
        assertEq(recv, e.paid, "I10/I11: Stipend paid what the caps and the tripwire allow");
        uint256 winners;
        uint256 forwarded;
        for (uint256 i = 0; i < quotes.length; ++i) {
            if (!quoted[rfqId][i]) {
                assertEq(euint64.unwrap(payouts[i]), bytes32(0), "a silent seller gets no transfer");
                continue;
            }
            bool w = plaintextOf(isWinner[i]);
            uint64 out = plaintextOf(payouts[i]);
            if (w) ++winners;
            assertEq(w, i == e.winner, "I2: the lowest quote wins, ties to the lowest index");
            assertEq(out, w ? recv : 0, "I3/I12: only the winner gets the receipt");
            forwarded += out;
            // I7, I8, I9: ACL
            bytes32 qh = euint64.unwrap(quotes[i]);
            assertFalse(IACLLike(ACLA).persistAllowed(qh, operator), "I7: operator on a quote");
            assertFalse(IACLLike(ACLA).persistAllowed(qh, owner), "I9: owner on a quote");
            assertFalse(IACLLike(ACLA).persistAllowed(qh, address(stipend)), "I9: Stipend on a quote");
            assertFalse(IACLLike(ACLA).persistAllowed(qh, address(token)), "I9: token on a quote");
            assertTrue(IACLLike(ACLA).persistAllowed(qh, s[i]), "the seller keeps its own quote");
            assertFalse(IACLLike(ACLA).persistAllowed(ebool.unwrap(isWinner[i]), operator), "I7: operator on a flag");
            assertFalse(IACLLike(ACLA).persistAllowed(euint64.unwrap(payouts[i]), operator), "I7: operator on a payout");
            for (uint256 j = 0; j < quotes.length; ++j) {
                if (j == i) continue;
                assertFalse(IACLLike(ACLA).persistAllowed(qh, s[j]), "I8: a seller on another's quote");
                assertFalse(
                    IACLLike(ACLA).persistAllowed(euint64.unwrap(payouts[i]), s[j]), "I8: a seller on another's payout"
                );
            }
        }
        assertEq(winners, 1, "I1: exactly one winner");
        assertEq(forwarded, recv, "I3: forwarded == received");
        assertEq(_balance(address(rfq)), 0, "I3: the escrow keeps nothing");
        if (recv == 0) assertEq(forwarded, 0, "I12: a refused payment pays nobody");
        assertFalse(IACLLike(ACLA).persistAllowed(euint64.unwrap(received), operator), "I7: operator on received");

        Stipend.AllowanceInfo memory info = stipend.getAllowance(allowanceId);
        assertEq(info.paymentsInPeriod, e.paymentsBefore + 1, "I4: exactly one Stipend payment per settlement");
        (,, euint64 lifetime) = _stipendState(allowanceId);
        assertEq(plaintextOf(lifetime), g.lifetimePaid, "I13: Stipend's lifetime spending matches the payments");
        if (g.tripwire && e.capRefusal) {
            (, bool armed) = _stipendClear(allowanceId, false);
            assertFalse(armed, "I11: a cap refusal locks the period");
        }
    }

    // -- views --------------------------------------------------------------------------------------------------------

    function _binding(uint256 rfqId) internal view returns (uint64 epoch, uint256 id) {
        (id, epoch,) = _bindingFull(rfqId);
    }

    function _bindingFull(uint256 rfqId) internal view returns (uint256 id, uint64 epoch, uint48 settleBy) {
        (id, epoch, settleBy,) = rfq.getRfqBinding(rfqId);
    }

    function _window(uint256 rfqId) internal view returns (uint48 deadline, uint48 settleBy) {
        (,, deadline,,,) = rfq.getRfq(rfqId);
        (,, settleBy) = _bindingFull(rfqId);
    }

    function _stipendState(uint256 id) internal view returns (euint64 perTx, euint64 spent, euint64 lifetime) {
        (perTx,, spent, lifetime) = stipend.getEncryptedState(id);
    }

    /// @dev Cleartext spent-in-period and tripwire state as the NEXT payment will see them.
    function _stipendClear(uint256 id, bool periodElapsed) internal returns (uint64 spent, bool armed) {
        if (periodElapsed) return (0, true);
        (, euint64 s_) = _stipendStateSpent(id);
        spent = euint64.unwrap(s_) == bytes32(0) ? 0 : plaintextOf(s_);
        (bool enabled, ebool a) = stipend.getTripwireState(id);
        armed = !enabled || ebool.unwrap(a) == bytes32(0) || plaintextOf(a);
    }

    function _stipendStateSpent(uint256 id) internal view returns (euint64 perTx, euint64 spent) {
        (perTx,, spent,) = stipend.getEncryptedState(id);
    }
}
