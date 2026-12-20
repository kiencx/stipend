// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {EncryptedInput} from "@fhevm/forge/LibEncryptedInput.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";
import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {Stipend} from "../../src/Stipend.sol";
import {StipendFaucet} from "../../src/StipendFaucet.sol";
import {StipendRFQ} from "../../src/StipendRFQ.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {ForkConfig} from "./ForkConfig.sol";

/// @title StipendRFQForkTest
/// @notice StipendRFQ composed with the DEPLOYED Stipend v3 (0xBe82…fDeA, its real bytecode and storage), the real
///         cUSDCMock and the deployed StipendFaucet, on a fork of chain 97. The FHEVM host contracts run the
///         fhevm-forge cleartext code with the real addresses (docs/fhevm-spike.md, "Method"). Proves: the real
///         token's `confidentialTransfer(address,bytes32)` from the escrow, the empty-proof import by the real
///         Stipend, the real ACL grants of both, and the HCU of every call against the real limits.
/// @dev Needs BNB_SMART_CHAIN_TESTNET_RPC_URL; setUp FAILS without it.
contract StipendRFQForkTest is TestFhevm {
    IERC7984Legacy internal constant CUSDC = IERC7984Legacy(0xbD875FBC6048461f703691793049Da082CeF9e78);
    Stipend internal constant STIPEND_V3 = Stipend(0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA);
    StipendFaucet internal constant FAUCET = StipendFaucet(0x441Aa472d14aa169CA8ec39aacbe7e60175431bf);
    address internal constant ACL = 0x9Adac873Ae2f737AF011f0778305Cff0B220ac36;
    uint32 internal constant DAY = 1 days;

    StipendRFQ internal rfq;
    uint256 internal allowanceId;

    address internal owner;
    uint256 internal ownerKey;
    address internal operator;
    uint256 internal operatorKey;
    address[3] internal s;
    uint256[3] internal sk;

    function setUp() public override {
        super.setUp();
        ForkConfig.requireRpc(vm);
        uint256 forkBlock = vm.envOr("BSC_TESTNET_FORK_BLOCK", uint256(0));
        FhevmChain memory chain = getFhevmChain("testnet", "bnb_smart_chain_testnet");
        if (forkBlock == 0) fhevm.createSelectFork(chain);
        else fhevm.createSelectFork(chain, forkBlock);

        (bool ok, bytes memory ret) = address(CUSDC).staticcall(abi.encodeWithSignature("inferredTotalSupply()"));
        require(ok, "inferredTotalSupply");
        forkUnknown(CUSDC.confidentialTotalSupply(), uint64(abi.decode(ret, (uint256))));

        (owner, ownerKey) = makeAddrAndKey("rfq-fork-owner");
        (operator, operatorKey) = makeAddrAndKey("rfq-fork-operator");
        (s[0], sk[0]) = makeAddrAndKey("rfq-fork-seller0");
        (s[1], sk[1]) = makeAddrAndKey("rfq-fork-seller1");
        (s[2], sk[2]) = makeAddrAndKey("rfq-fork-seller2");

        vm.prank(owner);
        FAUCET.claim(); // 100 cUSDCMock
        vm.startPrank(owner);
        CUSDC.setOperator(address(STIPEND_V3), uint48(block.timestamp + 2 days));
        rfq = new StipendRFQ(STIPEND_V3, operator);
        vm.stopPrank();
        allowanceId = _createFor(50e6, 90e6, false);
        address[] memory list = new address[](3);
        (list[0], list[1], list[2]) = (s[0], s[1], s[2]);
        vm.startPrank(owner);
        rfq.setSellers(list, true);
        rfq.setPolicy(2, true); // the operator may open second-price RFQs here (benchmarks cover both modes)
        vm.stopPrank();
    }

    function _createFor(uint64 perTx, uint64 period, bool tripwire) internal returns (uint256 id) {
        EncryptedInput memory e = encryptValues(tvUint64(perTx), tvUint64(period), address(STIPEND_V3), owner);
        vm.startPrank(owner);
        id = STIPEND_V3.createAllowance(
            address(rfq),
            e.externalEuint64At(0),
            e.externalEuint64At(1),
            e.inputProof(),
            DAY,
            uint48(block.timestamp + 7 days),
            10
        );
        if (tripwire) STIPEND_V3.setTripwire(id, true);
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
        rfqId = _openRaw(_sellers(n), uint48(block.timestamp + 1 hours), pricing, keccak256("fork spec"));
    }

    /// @dev The one place that knows `openRfq`'s signature. settleBy = deadline + 2 days.
    function _openRaw(address[] memory list, uint48 deadline, StipendRFQ.Pricing pricing, bytes32 spec)
        internal
        returns (uint256)
    {
        return rfq.openRfq(list, deadline, deadline + 2 days, pricing, spec, bytes32(0));
    }

    function _quote(uint256 rfqId, uint256 i, uint64 price) internal {
        (externalEuint64 h, bytes memory proof) = encryptUint64(price, address(rfq), s[i]);
        vm.prank(s[i]);
        rfq.submitQuote(rfqId, h, proof);
    }

    function _run(StipendRFQ.Pricing pricing, uint64 a, uint64 b, uint64 c) internal returns (uint256 rfqId) {
        rfqId = _open(3, pricing);
        _quote(rfqId, 0, a);
        _quote(rfqId, 1, b);
        _quote(rfqId, 2, c);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(operator);
        rfq.settle(rfqId);
    }

    function _bal(address who, uint256 key) internal returns (uint64) {
        euint64 b = CUSDC.confidentialBalanceOf(who);
        return euint64.unwrap(b) == bytes32(0) ? 0 : decrypt(b, address(CUSDC), key);
    }

    function decryptExternally(euint64 h, address c, uint256 key) external returns (uint64) {
        return decrypt(h, c, key);
    }

    function _refused(euint64 h, address c, uint256 key, string memory what) internal {
        try this.decryptExternally(h, c, key) returns (uint64 v) {
            emit log_named_uint(string.concat("UNEXPECTED decrypt: ", what), v);
            fail(string.concat("decryption should be refused: ", what));
        } catch (bytes memory err) {
            bytes4 sel = bytes4(err);
            assertTrue(
                sel == bytes4(keccak256("CleartextErrorUserNotAuthorizedForDecrypt(bytes32,address)"))
                    || sel == bytes4(keccak256("CleartextErrorContractNotAuthorizedForDecrypt(bytes32,address)")),
                string.concat("refused for an ACL reason: ", what)
            );
        }
    }

    function _assertOutcome(uint256 rfqId, uint256 winner, uint64 paid, uint64 spentTotal) internal {
        (euint64[] memory quotes, euint64 received, ebool[] memory w, euint64[] memory payouts) =
            rfq.getEncryptedRfq(rfqId);
        for (uint256 i = 0; i < 3; ++i) {
            assertEq(decrypt(payouts[i], address(CUSDC), sk[i]), i == winner ? paid : 0, "seller payout");
            assertEq(decrypt(w[i], address(rfq), ownerKey), i == winner, "owner: winner flag");
            _refused(quotes[i], address(rfq), ownerKey, "owner on a quote");
            _refused(quotes[i], address(rfq), operatorKey, "operator on a quote");
            _refused(quotes[i], address(rfq), sk[(i + 1) % 3], "another seller on a quote");
            assertFalse(IACL(ACL).persistAllowed(euint64.unwrap(quotes[i]), address(STIPEND_V3)));
        }
        assertEq(decrypt(received, address(CUSDC), ownerKey), paid, "owner: escrow receipt");
        _refused(received, address(CUSDC), operatorKey, "operator on the receipt");
        (,, euint64 spent, euint64 lifetime) = STIPEND_V3.getEncryptedState(allowanceId);
        assertEq(decrypt(spent, address(STIPEND_V3), ownerKey), spentTotal, "owner: spentInPeriod (Stipend view)");
        assertEq(decrypt(lifetime, address(STIPEND_V3), ownerKey), spentTotal, "owner: lifetimeSpent");
        // Nobody but the escrow holds its balance; read the cleartext with the test cheat.
        assertEq(plaintextOf(CUSDC.confidentialBalanceOf(address(rfq))), 0, "escrow keeps nothing");
    }

    // -- tests --------------------------------------------------------------------------------------------------------

    function test_fork_composesWithDeployedV3() public view {
        assertEq(address(rfq.token()), address(CUSDC));
        Stipend.AllowanceInfo memory info = STIPEND_V3.getAllowance(allowanceId);
        assertEq(info.agent, address(rfq));
        assertEq(info.owner, owner);
    }

    function test_fork_secondPrice_fullFlow() public {
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, 30e6, 20e6, 25e6);
        _assertOutcome(rfqId, 1, 25e6, 25e6);
        assertEq(_bal(owner, ownerKey), 100e6 - 25e6);
        assertEq(_bal(s[1], sk[1]), 25e6);
        assertEq(_bal(s[0], sk[0]), 0);
        assertEq(STIPEND_V3.getAllowance(allowanceId).paymentsInPeriod, 1);
    }

    function test_fork_firstPrice_fullFlow() public {
        uint256 rfqId = _run(StipendRFQ.Pricing.FirstPrice, 30e6, 40e6, 12e6);
        _assertOutcome(rfqId, 2, 12e6, 12e6);
    }

    function test_fork_budgetBelowEveryQuote_everyoneGetsZero() public {
        uint256 rfqId = _run(StipendRFQ.Pricing.SecondPrice, 70e6, 60e6, 80e6); // per-payment cap 50
        _assertOutcome(rfqId, 1, 0, 0);
        assertEq(_bal(owner, ownerKey), 100e6);
    }

    function test_fork_tripwire() public {
        allowanceId = _createFor(50e6, 90e6, true);
        uint256 a = _run(StipendRFQ.Pricing.SecondPrice, 70e6, 60e6, 80e6);
        _assertOutcome(a, 1, 0, 0);
        uint256 b = _run(StipendRFQ.Pricing.SecondPrice, 30e6, 20e6, 25e6); // locked for the rest of the period
        _assertOutcome(b, 1, 0, 0);
        (, ebool armed) = STIPEND_V3.getTripwireState(allowanceId);
        assertFalse(decrypt(armed, address(STIPEND_V3), ownerKey));
    }

    function test_fork_hcuAndGas() public {
        // Warm-up: first receipts of the escrow and the sellers.
        _run(StipendRFQ.Pricing.SecondPrice, 1, 1, 1);

        resetHCU();
        vm.prank(operator);
        uint256 rfqId = _openRaw(_sellers(3), uint48(block.timestamp + 1 hours), StipendRFQ.Pricing.SecondPrice, 0);
        _log("openRfq (3 sellers)", vm.lastCallGas().gasTotalUsed, lastHCU());

        (externalEuint64 h, bytes memory proof) = encryptUint64(30e6, address(rfq), s[0]);
        resetHCU();
        vm.prank(s[0]);
        rfq.submitQuote(rfqId, h, proof);
        _log("submitQuote", vm.lastCallGas().gasTotalUsed, lastHCU());
        _quote(rfqId, 1, 20e6);
        _quote(rfqId, 2, 25e6);
        vm.warp(block.timestamp + 1 hours);
        _settleMeasured("settle 3 sellers, second price", rfqId);

        _measureRun("settle 3 sellers, first price", StipendRFQ.Pricing.FirstPrice, 3);
        _measureRun("settle 2 sellers, second price", StipendRFQ.Pricing.SecondPrice, 2);
        _measureRun("settle 2 sellers, first price", StipendRFQ.Pricing.FirstPrice, 2);
        vm.warp(block.timestamp + DAY);
        _measureRun("settle 3 sellers, second price, with Stipend period rollover", StipendRFQ.Pricing.SecondPrice, 3);

        allowanceId = _createFor(50e6, 90e6, true);
        _measureRun("settle 3 sellers, second price, tripwire on", StipendRFQ.Pricing.SecondPrice, 3);
    }

    /// @dev Fresh sellers' first receipt costs one extra trivial encryption in the token; measure it too.
    function test_fork_hcu_freshSellers() public {
        uint256 rfqId = _open(3, StipendRFQ.Pricing.SecondPrice);
        _quote(rfqId, 0, 30e6);
        _quote(rfqId, 1, 20e6);
        _quote(rfqId, 2, 25e6);
        vm.warp(block.timestamp + 1 hours);
        _settleMeasured("settle 3 sellers, second price, fresh escrow and sellers", rfqId);
    }

    function _measureRun(string memory label, StipendRFQ.Pricing pricing, uint256 n) internal {
        uint256 rfqId = _open(n, pricing);
        for (uint256 i = 0; i < n; ++i) {
            _quote(rfqId, i, uint64(10e6 + i));
        }
        vm.warp(block.timestamp + 1 hours);
        _settleMeasured(label, rfqId);
    }

    function _settleMeasured(string memory label, uint256 rfqId) internal {
        resetHCU();
        vm.prank(operator);
        rfq.settle(rfqId);
        _log(label, vm.lastCallGas().gasTotalUsed, lastHCU());
    }

    function _log(string memory label, uint256 gas, FhevmHCUMeter memory m) internal {
        emit log_named_uint(string.concat(label, ": HCU tx"), m.transaction);
        emit log_named_uint(string.concat(label, ": HCU depth"), m.maxHandle);
        emit log_named_uint(string.concat(label, ": gas (cleartext host code, not real)"), gas);
        assertLe(m.transaction, 20_000_000);
        assertLe(m.maxHandle, 5_000_000);
    }
}
