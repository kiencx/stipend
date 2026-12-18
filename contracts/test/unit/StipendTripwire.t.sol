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

    uint64 internal constant PROBE_RANGE = 100e6; // the prober knows the per-payment cap is below 100.00
    uint64 internal constant SECRET_CAP = 37_421_337; // 37.421337
    uint16 internal constant PROBE_RATE = 10; // maxPaymentsPerPeriod

    struct ProbeResult {
        uint64 found;
        uint256 periods;
        uint256 payments;
    }

    /// @dev A binary search over the per-payment cap by an agent that reads its own receipts (amount or zero).
    ///      `aware`: after a zero receipt it waits for the next period, assuming the tripwire may have locked it.
    function _probe(uint256 id, bool aware) internal returns (ProbeResult memory r) {
        uint64 lo = 0; // highest amount seen paid
        uint64 hi = PROBE_RANGE + 1; // lowest amount seen refused
        r.periods = 1;
        while (hi - lo > 1) {
            if (stipend.getAllowance(id).paymentsInPeriod >= PROBE_RATE) {
                vm.warp(block.timestamp + DAY);
                ++r.periods;
            }
            uint64 mid = lo + (hi - lo) / 2;
            uint64 moved = _moved(_pay(id, mid));
            ++r.payments;
            if (moved == mid) {
                lo = mid;
            } else {
                hi = mid;
                if (aware && hi - lo > 1) {
                    vm.warp(block.timestamp + DAY);
                    ++r.periods;
                }
            }
        }
        r.found = lo;
    }

    function _probeSetup() internal returns (uint256 id) {
        _fund(owner, 10_000e6);
        id = _createFull(owner, agent, SECRET_CAP, 10_000e6, DAY, uint48(block.timestamp + 365 days), PROBE_RATE);
    }

    function test_probe_withoutTripwire_findsTheExactCapInAFewPeriods() public {
        uint256 id = _probeSetup();
        ProbeResult memory r = _probe(id, false);
        emit log_named_uint("no tripwire: periods", r.periods);
        emit log_named_uint("no tripwire: payments", r.payments);
        assertEq(r.found, SECRET_CAP, "exact cap recovered");
        assertLe(r.periods, 3);
    }

    function test_probe_withTripwire_aNaiveProberIsMisled() public {
        uint256 id = _probeSetup();
        _enable(id);
        ProbeResult memory r = _probe(id, false);
        emit log_named_uint("tripwire, naive: found", r.found);
        emit log_named_uint("tripwire, naive: periods", r.periods);
        assertTrue(r.found < SECRET_CAP, "locked zeros look like refusals and push the search below the cap");
    }

    function test_probe_withTripwire_anAwareProberNeedsOnePeriodPerRefusal() public {
        uint256 id = _probeSetup();
        _enable(id);
        ProbeResult memory r = _probe(id, true);
        emit log_named_uint("tripwire, aware: periods", r.periods);
        emit log_named_uint("tripwire, aware: payments", r.payments);
        assertEq(r.found, SECRET_CAP, "it still gets there, eventually");
        assertGe(r.periods, 10, "about one period per refusal instead of ~3 in total");
    }
}
