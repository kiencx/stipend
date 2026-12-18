// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {EncryptedInput} from "@fhevm/forge/LibEncryptedInput.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";
import {ebool, euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {Stipend} from "../../src/Stipend.sol";
import {StipendFaucet} from "../../src/StipendFaucet.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {ForkConfig} from "./ForkConfig.sol";

/// @title StipendForkTest
/// @notice Stipend and StipendFaucet against the REAL cUSDCMock (proxy + implementation bytecode) and USDCMock on a
///         fork of chain 97, through the fhevm-forge library. The FHEVM host contracts keep their real storage and addresses but
///         run the library's cleartext code (see docs/fhevm-spike.md, "Method"). Proves: the token's real checks, its real
///         order of FHE operations (handle derivation, collisions) and its real ACL grants. Does not prove: the real
///         ACL/executor code, coprocessors, KMS, relayer (the live smoke run does).
/// @dev Needs BNB_SMART_CHAIN_TESTNET_RPC_URL; setUp FAILS without it.
contract StipendForkTest is TestFhevm {
    IERC7984Legacy internal constant CUSDC = IERC7984Legacy(0xbD875FBC6048461f703691793049Da082CeF9e78);
    address internal constant ACL = 0x9Adac873Ae2f737AF011f0778305Cff0B220ac36;
    uint256 internal constant FAUCET_AMOUNT = 100e6;
    uint32 internal constant DAY = 1 days;

    Stipend internal stipend;
    StipendFaucet internal faucet;

    address internal owner;
    uint256 internal ownerKey;
    address internal agent;
    uint256 internal agentKey;
    address internal merchant;
    uint256 internal merchantKey;
    address internal viewer;
    uint256 internal viewerKey;
    address internal outsider;
    uint256 internal outsiderKey;
    uint256 internal nonce;

    function setUp() public override {
        super.setUp();
        ForkConfig.requireRpc(vm);
        uint256 forkBlock = vm.envOr("BSC_TESTNET_FORK_BLOCK", uint256(0));
        FhevmChain memory chain = getFhevmChain("testnet", "bnb_smart_chain_testnet");
        if (forkBlock == 0) fhevm.createSelectFork(chain);
        else fhevm.createSelectFork(chain, forkBlock);

        // The total supply was computed before the fork: state its cleartext (see SpikePayFork.t.sol).
        (bool ok, bytes memory ret) = address(CUSDC).staticcall(abi.encodeWithSignature("inferredTotalSupply()"));
        require(ok, "inferredTotalSupply");
        forkUnknown(CUSDC.confidentialTotalSupply(), uint64(abi.decode(ret, (uint256))));

        (owner, ownerKey) = makeAddrAndKey("fork-owner");
        (agent, agentKey) = makeAddrAndKey("fork-agent");
        (merchant, merchantKey) = makeAddrAndKey("fork-merchant"); // never funded
        (viewer, viewerKey) = makeAddrAndKey("fork-viewer");
        (outsider, outsiderKey) = makeAddrAndKey("fork-outsider");

        stipend = new Stipend(CUSDC);
        faucet = new StipendFaucet(CUSDC, FAUCET_AMOUNT);

        vm.prank(owner);
        faucet.claim();
        vm.prank(owner);
        CUSDC.setOperator(address(stipend), uint48(block.timestamp + 2 days));
    }

    // -- helpers ------------------------------------------------------------------------------------------------------

    function _create(uint64 perTx, uint64 period) internal returns (uint256 id) {
        EncryptedInput memory e = encryptValues(tvUint64(perTx), tvUint64(period), address(stipend), owner);
        vm.prank(owner);
        id = stipend.createAllowance(
            agent,
            e.externalEuint64At(0),
            e.externalEuint64At(1),
            e.inputProof(),
            DAY,
            uint48(block.timestamp + 7 days),
            20
        );
    }

    function _updateCaps(uint256 id, uint64 perTx, uint64 period) internal {
        EncryptedInput memory e = encryptValues(tvUint64(perTx), tvUint64(period), address(stipend), owner);
        vm.prank(owner);
        stipend.updateCaps(id, e.externalEuint64At(0), e.externalEuint64At(1), e.inputProof());
    }

    function _pay(uint256 id, uint64 amount) internal returns (euint64) {
        (externalEuint64 h, bytes memory proof) = encryptUint64(amount, address(stipend), agent);
        vm.prank(agent);
        return stipend.pay(id, merchant, h, proof, keccak256(abi.encode(++nonce)));
    }

    function decryptExternally(euint64 h, address c, uint256 key) external returns (uint64) {
        return decrypt(h, c, key);
    }

    /// @dev A refusal must be the KMS verifier refusing for an ACL reason (user or context not authorised).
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

    // -- tests --------------------------------------------------------------------------------------------------------

    function test_fork_bscConfigAndPinnedToken() public view {
        assertEq(block.chainid, 97);
        assertEq(getFhevmCoprocessorConfigOf(address(stipend)).acl, ACL);
        assertEq(address(stipend.token()), address(CUSDC));
        assertEq(address(faucet.underlying()), CUSDC.underlying());
    }

    function test_fork_faucetWrapsToCallerOncePerDay() public {
        assertEq(decrypt(CUSDC.confidentialBalanceOf(owner), address(CUSDC), ownerKey), FAUCET_AMOUNT);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(StipendFaucet.TooSoon.selector, block.timestamp + 1 days));
        faucet.claim();
    }

    function test_fork_fullFlowAndWhoDecryptsWhat() public {
        uint256 id = _create(50e6, 120e6);
        vm.prank(owner);
        stipend.addViewer(id, viewer);

        euint64 inCap = _pay(id, 25e6);
        euint64 overCap = _pay(id, 80e6);

        assertEq(decrypt(inCap, address(CUSDC), merchantKey), 25e6, "merchant: in-cap receipt");
        assertEq(decrypt(overCap, address(CUSDC), merchantKey), 0, "merchant: over-cap receipt is 0");
        assertEq(decrypt(inCap, address(CUSDC), agentKey), 25e6, "agent: own receipt");
        assertEq(decrypt(inCap, address(CUSDC), viewerKey), 25e6, "viewer: receipt");
        assertEq(decrypt(inCap, address(CUSDC), ownerKey), 25e6, "owner: receipt (token grants from)");

        (euint64 perTx, euint64 period, euint64 spent, euint64 lifetime) = stipend.getEncryptedState(id);
        assertEq(decrypt(perTx, address(stipend), ownerKey), 50e6);
        assertEq(decrypt(period, address(stipend), ownerKey), 120e6);
        assertEq(decrypt(spent, address(stipend), ownerKey), 25e6);
        assertEq(decrypt(lifetime, address(stipend), ownerKey), 25e6);
        assertEq(decrypt(period, address(stipend), viewerKey), 120e6, "viewer: cap");

        // Headline: the agent cannot read a cap, under either context.
        assertFalse(IACL(ACL).persistAllowed(euint64.unwrap(perTx), agent));
        assertFalse(IACL(ACL).persistAllowed(euint64.unwrap(period), agent));
        _refused(perTx, address(stipend), agentKey, "agent perTx");
        _refused(period, address(stipend), agentKey, "agent period");
        _refused(period, address(CUSDC), agentKey, "agent period, token context");
        _refused(spent, address(stipend), merchantKey, "merchant spent");
        _refused(inCap, address(CUSDC), outsiderKey, "outsider receipt");
        assertFalse(IACL(ACL).persistAllowed(euint64.unwrap(inCap), address(stipend)), "no persistent receipt access");

        assertEq(decrypt(CUSDC.confidentialBalanceOf(owner), address(CUSDC), ownerKey), FAUCET_AMOUNT - 25e6);
    }

    function test_fork_collision_neverFundedMerchant() public {
        uint256 id = _create(50e6, 120e6);
        _pay(id, 25e6);
        (,, euint64 spent, euint64 lifetime) = stipend.getEncryptedState(id);
        euint64 bal = CUSDC.confidentialBalanceOf(merchant);
        emit log_named_bytes32("spentInPeriod", euint64.unwrap(spent));
        emit log_named_bytes32("merchant balance", euint64.unwrap(bal));
        assertTrue(euint64.unwrap(spent) != euint64.unwrap(bal), "regression: accumulator != fresh merchant balance");
        assertTrue(euint64.unwrap(lifetime) != euint64.unwrap(bal));
        assertFalse(IACL(ACL).persistAllowed(euint64.unwrap(spent), merchant));
        _refused(spent, address(stipend), merchantKey, "merchant on spent");
        _refused(bal, address(CUSDC), ownerKey, "owner on merchant balance");
    }

    function test_fork_ownerShortOfFunds() public {
        uint256 id = _create(type(uint64).max, type(uint64).max);
        euint64 t = _pay(id, uint64(FAUCET_AMOUNT) + 1);
        assertEq(decrypt(t, address(CUSDC), merchantKey), 0);
        (,, euint64 spent,) = stipend.getEncryptedState(id);
        assertEq(decrypt(spent, address(stipend), ownerKey), 0);
    }

    function test_fork_capLoweredBelowSpentAndRollover() public {
        uint256 id = _create(100e6, 100e6);
        assertEq(decrypt(_pay(id, 60e6), address(CUSDC), merchantKey), 60e6);
        _updateCaps(id, 100e6, 30e6);
        assertEq(decrypt(_pay(id, 1), address(CUSDC), merchantKey), 0, "no room, no wrap-around");
        (,, euint64 spent, euint64 lifetime) = stipend.getEncryptedState(id);
        assertEq(decrypt(spent, address(stipend), ownerKey), 60e6, "updateCaps kept spending");
        vm.warp(block.timestamp + DAY);
        assertEq(decrypt(_pay(id, 30e6), address(CUSDC), merchantKey), 30e6, "new period, new cap");
        (,, spent, lifetime) = stipend.getEncryptedState(id);
        assertEq(decrypt(spent, address(stipend), ownerKey), 30e6);
        assertEq(decrypt(lifetime, address(stipend), ownerKey), 90e6);
    }

    function test_fork_operatorRequired() public {
        uint256 id = _create(50e6, 120e6);
        vm.prank(owner);
        CUSDC.setOperator(address(stipend), 0);
        (externalEuint64 h, bytes memory proof) = encryptUint64(1, address(stipend), agent);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSignature("ERC7984UnauthorizedSpender(address,address)", owner, address(stipend)));
        stipend.pay(id, merchant, h, proof, bytes32(0));
    }

    function test_fork_hcuAndGas() public {
        uint256 id = _create(50e6, 120e6);
        _measure("pay() first payment, fresh merchant", id, 10e6);
        _measure("pay() steady state", id, 10e6);
        vm.warp(block.timestamp + DAY);
        _measure("pay() with period rollover", id, 10e6);
    }

    function test_fork_hcuAndGas_tripwire() public {
        uint256 id = _create(50e6, 120e6);
        resetHCU();
        vm.prank(owner);
        stipend.setTripwire(id, true);
        emit log_named_uint("setTripwire(true): HCU tx", lastHCU().transaction);
        _measure("pay() tripwire, first payment, fresh merchant", id, 10e6);
        FhevmHCUMeter memory paid = _measure("pay() tripwire, steady state", id, 10e6);
        FhevmHCUMeter memory refused = _measure("pay() tripwire, refused (trips)", id, 60e6);
        FhevmHCUMeter memory locked = _measure("pay() tripwire, locked (within the caps)", id, 10e6);
        // The same FHE work whatever the outcome: nothing in the HCU tells a paid, refused or locked payment apart.
        assertEq(refused.transaction, paid.transaction, "HCU tx: refused == paid");
        assertEq(locked.transaction, paid.transaction, "HCU tx: locked == paid");
        assertEq(refused.maxHandle, paid.maxHandle, "HCU depth: refused == paid");
        assertEq(locked.maxHandle, paid.maxHandle, "HCU depth: locked == paid");
        vm.warp(block.timestamp + DAY);
        _measure("pay() tripwire, with period rollover", id, 10e6);
        assertTrue(decrypt(_armedOf(id), address(stipend), ownerKey), "re-armed by the rollover");
    }

    function _armedOf(uint256 id) internal view returns (ebool armed) {
        (, armed) = stipend.getTripwireState(id);
    }

    function _measure(string memory label, uint256 id, uint64 amount) internal returns (FhevmHCUMeter memory m) {
        (externalEuint64 h, bytes memory proof) = encryptUint64(amount, address(stipend), agent);
        resetHCU();
        vm.prank(agent);
        stipend.pay(id, merchant, h, proof, keccak256(abi.encode(label, ++nonce)));
        uint256 gas = vm.lastCallGas().gasTotalUsed;
        m = lastHCU();
        emit log_named_uint(string.concat(label, ": HCU tx"), m.transaction);
        emit log_named_uint(string.concat(label, ": HCU depth"), m.maxHandle);
        emit log_named_uint(string.concat(label, ": gas (cleartext host code, not real)"), gas);
        assertLe(m.transaction, 20_000_000);
        assertLe(m.maxHandle, 5_000_000);
    }
}
