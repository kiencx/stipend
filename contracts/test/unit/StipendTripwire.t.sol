// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";

import {Stipend} from "../../src/Stipend.sol";
import {StipendTestBase} from "./StipendTestBase.sol";

/// @notice The tripwire (mitigation of finding R3, cap probing): while it is on, the first payment in a period that a
///         cap refuses locks the rest of the period under FHE, so a prober gets at most one refusal per period.
contract StipendTripwireTest is StipendTestBase {
    // -- helpers ------------------------------------------------------------------------------------------------------

    function _enable(uint256 id) internal {
        vm.prank(owner);
        stipend.setTripwire(id, true);
    }

    function _armed(uint256 id) internal view returns (ebool h) {
        (, h) = stipend.getTripwireState(id);
    }

    function _ownerSeesArmed(uint256 id) internal returns (bool) {
        return decrypt(_armed(id), address(stipend), ownerKey);
    }

    function decryptBoolExternally(ebool h, address contractAddress, uint256 key) external returns (bool) {
        return decrypt(h, contractAddress, key);
    }

    function _canDecryptBool(ebool h, uint256 key) internal returns (bool) {
        try this.decryptBoolExternally(h, address(stipend), key) returns (bool) {
            return true;
        } catch {
            return false;
        }
    }

    function _moved(euint64 transferred) internal returns (uint64) {
        return plaintextOf(transferred);
    }

    // -- behaviour ----------------------------------------------------------------------------------------------------

    function test_tripwire_offByDefault_aRefusalDoesNotLockThePeriod() public {
        uint256 id = _create(50e6, 120e6);
        (bool enabled, ebool armed) = stipend.getTripwireState(id);
        assertFalse(enabled);
        assertEq(ebool.unwrap(armed), bytes32(0), "no tripwire state until it is turned on");

        assertEq(_moved(_pay(id, 60e6)), 0, "over the per-payment cap: refused");
        assertEq(_moved(_pay(id, 10e6)), 10e6, "without the tripwire the next payment goes through");
    }

    function test_tripwire_aRefusalLocksTheRestOfThePeriod() public {
        uint256 id = _create(50e6, 120e6);
        _enable(id);
        assertTrue(_ownerSeesArmed(id), "armed when turned on");

        assertEq(_moved(_pay(id, 10e6)), 10e6, "within the caps: paid");
        assertTrue(_ownerSeesArmed(id), "a paid payment keeps it armed");

        assertEq(_moved(_pay(id, 60e6)), 0, "over the per-payment cap: refused");
        assertFalse(_ownerSeesArmed(id), "tripped");

        assertEq(_moved(_pay(id, 1)), 0, "locked: even 1 unit moves zero");
        assertEq(_moved(_pay(id, 10e6)), 0, "still locked");
        assertFalse(_ownerSeesArmed(id), "stays tripped");

        (euint64 spent,) = _spent(id);
        assertEq(plaintextOf(spent), 10e6, "spending counts only what moved");
        assertEq(_balance(merchant), 10e6);
    }

    function test_tripwire_aPeriodBudgetRefusalAlsoTrips() public {
        uint256 id = _create(50e6, 60e6);
        _enable(id);
        assertEq(_moved(_pay(id, 40e6)), 40e6);
        assertEq(_moved(_pay(id, 30e6)), 0, "over the room left in the period");
        assertEq(_moved(_pay(id, 5e6)), 0, "would fit the room, but the period is locked");
        assertFalse(_ownerSeesArmed(id));
    }

    function test_tripwire_theOwnersBalanceBeingShortDoesNotTripIt() public {
        uint256 id = _create(type(uint64).max, type(uint64).max);
        _enable(id);
        // Within both caps, but the owner holds only FUND: the token moves 0. Not a cap refusal, so no lock.
        assertEq(_moved(_pay(id, FUND + 1)), 0, "the token moved nothing");
        assertTrue(_ownerSeesArmed(id), "a short balance is not a cap refusal: still armed");
        assertEq(_moved(_pay(id, 10e6)), 10e6, "the next payment goes through");
        assertTrue(_ownerSeesArmed(id));
    }

    function test_tripwire_aZeroAmountDoesNotTripIt() public {
        uint256 id = _create(50e6, 120e6);
        _enable(id);
        assertEq(_moved(_pay(id, 0)), 0);
        assertTrue(_ownerSeesArmed(id), "0 is within every cap: still armed");
        assertEq(_moved(_pay(id, 10e6)), 10e6);
    }

    function test_tripwire_aNewPeriodRearmsIt() public {
        uint256 id = _create(50e6, 120e6);
        _enable(id);
        _pay(id, 60e6);
        assertEq(_moved(_pay(id, 10e6)), 0, "locked");

        vm.warp(block.timestamp + DAY);
        // Until the next payment rolls the period over, the state still describes the previous period.
        assertTrue(stipend.getAllowance(id).periodElapsed);
        assertFalse(_ownerSeesArmed(id));

        assertEq(_moved(_pay(id, 10e6)), 10e6, "new period: armed again");
        assertTrue(_ownerSeesArmed(id));
    }

    function test_tripwire_ownerCanRearmWithinThePeriod() public {
        uint256 id = _create(50e6, 120e6);
        _enable(id);
        _pay(id, 60e6);
        assertFalse(_ownerSeesArmed(id));

        vm.expectEmit(true, false, false, true, address(stipend));
        emit Stipend.TripwireRearmed(id);
        vm.prank(owner);
        stipend.rearmTripwire(id);
        assertTrue(_ownerSeesArmed(id));
        assertEq(_moved(_pay(id, 10e6)), 10e6, "rearmed: paid");
    }

    function test_tripwire_turningItOffUnlocksAndOnRearms() public {
        uint256 id = _create(50e6, 120e6);
        _enable(id);
        _pay(id, 60e6);

        vm.prank(owner);
        stipend.setTripwire(id, false);
        assertEq(_moved(_pay(id, 10e6)), 10e6, "off: the lock no longer applies");
        assertEq(_moved(_pay(id, 60e6)), 0, "off: over the cap is refused as before");
        assertEq(_moved(_pay(id, 10e6)), 10e6, "off: and does not lock");

        _enable(id);
        assertTrue(_ownerSeesArmed(id), "turning it back on arms it");
        assertEq(_moved(_pay(id, 10e6)), 10e6);
    }

    function test_tripwire_ownerOnlyAndNotOnRevoked() public {
        uint256 id = _create(50e6, 120e6);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.NotOwner.selector, id, agent));
        stipend.setTripwire(id, true);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Stipend.TripwireNotEnabled.selector, id));
        stipend.rearmTripwire(id);

        vm.expectEmit(true, false, false, true, address(stipend));
        emit Stipend.TripwireSet(id, true);
        _enable(id);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Stipend.NotOwner.selector, id, agent));
        stipend.rearmTripwire(id);

        vm.prank(owner);
        stipend.revoke(id);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowanceRevoked.selector, id));
        stipend.setTripwire(id, false);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Stipend.AllowanceRevoked.selector, id));
        stipend.rearmTripwire(id);

        vm.expectRevert(abi.encodeWithSelector(Stipend.UnknownAllowance.selector, 99));
        stipend.getTripwireState(99);
    }

    // -- confidentiality ----------------------------------------------------------------------------------------------

    function test_tripwire_onlyOwnerAndViewersCanDecryptTheState() public {
        uint256 id = _create(50e6, 120e6);
        vm.prank(owner);
        stipend.addViewer(id, viewer);
        _enable(id);
        _pay(id, 60e6);

        ebool armed = _armed(id);
        assertFalse(decrypt(armed, address(stipend), ownerKey));
        assertFalse(decrypt(armed, address(stipend), viewerKey));
        assertFalse(_canDecryptBool(armed, agentKey), "agent refused");
        assertFalse(_canDecryptBool(armed, merchantKey), "merchant refused");
        assertFalse(_canDecryptBool(armed, outsiderKey), "outsider refused");
        assertFalse(IACL(acl).persistAllowed(ebool.unwrap(armed), agent));
        assertFalse(IACL(acl).persistAllowed(ebool.unwrap(armed), address(token)));
    }

    function test_tripwire_aViewerAddedLaterGetsTheCurrentState() public {
        uint256 id = _create(50e6, 120e6);
        _enable(id);
        _pay(id, 60e6);
        vm.prank(owner);
        stipend.addViewer(id, viewer);
        assertFalse(decrypt(_armed(id), address(stipend), viewerKey));
    }

    function test_tripwire_theStoredHandleChangesOnEveryPaymentWhateverTheOutcome() public {
        uint256 id = _create(50e6, 120e6);
        _enable(id);
        bytes32 h0 = ebool.unwrap(_armed(id));
        _pay(id, 10e6); // paid
        bytes32 h1 = ebool.unwrap(_armed(id));
        _pay(id, 60e6); // refused
        bytes32 h2 = ebool.unwrap(_armed(id));
        _pay(id, 10e6); // locked
        bytes32 h3 = ebool.unwrap(_armed(id));
        assertTrue(h0 != h1 && h1 != h2 && h2 != h3 && h0 != h2 && h1 != h3, "no handle repeats");
    }

    function test_tripwire_aLockedReceiptLooksLikeAnyRefusal() public {
        uint256 id = _create(50e6, 120e6);
        _enable(id);
        euint64 refused = _pay(id, 60e6);
        euint64 locked = _pay(id, 10e6);
        // Both are encrypted zeros the agent can decrypt; nothing public tells them apart.
        assertEq(decrypt(refused, address(token), agentKey), 0);
        assertEq(decrypt(locked, address(token), agentKey), 0);
        assertEq(stipend.getAllowance(id).paymentsInPeriod, 2);
        (bool enabled,) = stipend.getTripwireState(id);
        assertTrue(enabled, "only whether the tripwire is on is public");
    }

    // -- probing ------------------------------------------------------------------------------------------------------
    // The same scenario, with the same algorithms and the same numbers, is replayed in apps/web/lib/leak-lab/probe.ts
    // and pinned in apps/web/test/probe.test.ts. Change one, change both.

    uint64 internal constant PROBE_RANGE = 100e6; // the prober knows the per-payment cap is below 100.00
    uint64 internal constant SECRET_CAP = 37_421_337; // 37.421337
    uint16 internal constant PROBE_RATE = 10; // maxPaymentsPerPeriod

    // Pinned results (the real contract, read with -vv); probe.test.ts pins the same.
    uint256 internal constant P_PLAIN_PERIODS = 3;
    uint256 internal constant P_PLAIN_PAYMENTS = 27;
    uint256 internal constant P_PLAIN_MOVED = 611_881_777;
    uint64 internal constant P_NAIVE_FOUND = 97_655;
    uint256 internal constant P_NAIVE_PERIODS = 3;
    uint256 internal constant P_NAIVE_PAYMENTS = 27;
    uint256 internal constant P_NAIVE_MOVED = 1_562_493;
    uint256 internal constant P_AWARE_PERIODS = 11;
    uint256 internal constant P_AWARE_PAYMENTS = 27;
    uint256 internal constant P_AWARE_MOVED = 611_881_777;
    uint256 internal constant P_ASC_PERIODS = 8;
    uint256 internal constant P_ASC_PAYMENTS = 40;
    uint256 internal constant P_ASC_MOVED = 1_138_206_746;

    struct ProbeResult {
        uint64 found;
        uint256 periods;
        uint256 payments;
        uint256 moved; // total that moved to the merchant while probing
    }

    function _nextPeriod(ProbeResult memory r) internal {
        vm.warp(block.timestamp + DAY);
        ++r.periods;
    }

    /// @dev A binary search over the per-payment cap by an agent that reads its own receipts (amount or zero).
    ///      `aware`: after a zero receipt it waits for the next period, assuming the tripwire may have locked it.
    ///      Payments in the period are counted here, not read from the contract: `paymentsInPeriod` only rolls over on
    ///      the next payment, so after a warp it still shows the old period.
    function _probe(uint256 id, bool aware) internal returns (ProbeResult memory r) {
        uint64 lo = 0; // highest amount seen paid
        uint64 hi = PROBE_RANGE + 1; // lowest amount seen refused
        uint256 inPeriod = 0;
        r.periods = 1;
        while (hi - lo > 1) {
            if (inPeriod >= PROBE_RATE) {
                _nextPeriod(r);
                inPeriod = 0;
            }
            uint64 mid = lo + (hi - lo) / 2;
            uint64 moved = _moved(_pay(id, mid));
            ++r.payments;
            ++inPeriod;
            r.moved += moved;
            if (moved == mid) {
                lo = mid;
            } else {
                hi = mid;
                if (aware && hi - lo > 1) {
                    _nextPeriod(r);
                    inPeriod = 0;
                }
            }
        }
        r.found = lo;
    }

    /// @dev The better search against the tripwire: one refusal per period is all it can use, so in each period it pays
    ///      ascending amounts that split (lo, hi) into PROBE_RATE + 1 equal steps, lo + (hi - lo) * k / (PROBE_RATE + 1)
    ///      for k = 1..PROBE_RATE (skipping repeats), and stops at the first zero. About log2(PROBE_RATE + 1) bits per
    ///      period instead of one, and it moves more funds, as every step below the cap is paid.
    function _probeAscending(uint256 id) internal returns (ProbeResult memory r) {
        uint64 lo = 0;
        uint64 hi = PROBE_RANGE + 1;
        r.periods = 1;
        bool first = true;
        while (hi - lo > 1) {
            if (!first) _nextPeriod(r);
            first = false;
            uint64 base = lo;
            uint64 width = hi - lo;
            for (uint64 k = 1; k <= PROBE_RATE; ++k) {
                uint64 amount = base + (width * k) / (PROBE_RATE + 1);
                if (amount <= lo) continue;
                uint64 moved = _moved(_pay(id, amount));
                ++r.payments;
                r.moved += moved;
                if (moved == amount) {
                    lo = amount;
                } else {
                    hi = amount;
                    break;
                }
            }
        }
        r.found = lo;
    }

    function _probeSetup() internal returns (uint256 id) {
        _fund(owner, 10_000e6);
        id = _createFull(owner, agent, SECRET_CAP, 10_000e6, DAY, uint48(block.timestamp + 365 days), PROBE_RATE);
    }

    function _logProbe(string memory name, ProbeResult memory r) internal {
        emit log_string(name);
        emit log_named_uint("  found", r.found);
        emit log_named_uint("  periods", r.periods);
        emit log_named_uint("  payments", r.payments);
        emit log_named_uint("  moved", r.moved);
    }

    function _assertProbe(ProbeResult memory r, uint64 found, uint256 periods, uint256 payments, uint256 moved)
        internal
        pure
    {
        assertEq(r.found, found, "found");
        assertEq(r.periods, periods, "periods");
        assertEq(r.payments, payments, "payments");
        assertEq(r.moved, moved, "moved");
    }

    function test_probe_withoutTripwire_findsTheExactCapInAFewPeriods() public {
        uint256 id = _probeSetup();
        ProbeResult memory r = _probe(id, false);
        _logProbe("no tripwire, binary search", r);
        _assertProbe(r, SECRET_CAP, P_PLAIN_PERIODS, P_PLAIN_PAYMENTS, P_PLAIN_MOVED);
    }

    function test_probe_withTripwire_aNaiveProberIsMisled() public {
        uint256 id = _probeSetup();
        _enable(id);
        ProbeResult memory r = _probe(id, false);
        _logProbe("tripwire, naive binary search", r);
        _assertProbe(r, P_NAIVE_FOUND, P_NAIVE_PERIODS, P_NAIVE_PAYMENTS, P_NAIVE_MOVED);
        assertTrue(r.found < SECRET_CAP, "locked zeros look like refusals and push the search below the cap");
    }

    function test_probe_withTripwire_anAwareBinaryProberNeedsOnePeriodPerRefusal() public {
        uint256 id = _probeSetup();
        _enable(id);
        ProbeResult memory r = _probe(id, true);
        _logProbe("tripwire, aware binary search", r);
        _assertProbe(r, SECRET_CAP, P_AWARE_PERIODS, P_AWARE_PAYMENTS, P_AWARE_MOVED);
    }

    function test_probe_withTripwire_anAscendingProberNeedsAboutLogRatePlusOnePeriods() public {
        uint256 id = _probeSetup();
        _enable(id);
        ProbeResult memory r = _probeAscending(id);
        _logProbe("tripwire, ascending search", r);
        _assertProbe(r, SECRET_CAP, P_ASC_PERIODS, P_ASC_PAYMENTS, P_ASC_MOVED);
        // ceil(log_11(100e6 + 1)) = 8: the tripwire slows a good prober down, it does not stop it.
        assertLe(r.periods, 8);
    }
}
