// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {EncryptedInput} from "@fhevm/forge/LibEncryptedInput.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";
import {IFHEVMExecutor} from "@fhevm/forge/interfaces/IFHEVMExecutor.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {ZamaConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

import {SpikePay} from "../src/SpikePay.sol";
import {IERC7984Legacy} from "../src/interfaces/IERC7984Legacy.sol";

interface IUSDCMock {
    function mint(address to, uint256 amount) external;
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @dev Deploys a contract inheriting ZamaEthereumConfig, to show that it does not support chain 97 (A7).
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

contract EthConfigProbe is ZamaEthereumConfig {}

/// @title SpikePayForkTest
/// @notice Fork of BNB Smart Chain testnet (chain 97) through the fhevm-forge library. The cUSDCMock proxy, its implementation and
///         the USDCMock are the REAL deployed bytecode. The FHEVM host contracts (ACL, executor, input verifier, KMS
///         verifier, HCU limit) keep their REAL storage and addresses, but fhevm-forge swaps their code for its
///         cleartext implementation and registers its own input/KMS signers (see docs/spike.md, "What the fork proves").
/// @dev Needs BNB_SMART_CHAIN_TESTNET_RPC_URL; every test skips without it.
contract SpikePayForkTest is TestFhevm {
    IERC7984Legacy internal constant CUSDC = IERC7984Legacy(0xbD875FBC6048461f703691793049Da082CeF9e78);
    IUSDCMock internal constant USDC = IUSDCMock(0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC);
    address internal constant ACL = 0x9Adac873Ae2f737AF011f0778305Cff0B220ac36;
    address internal constant EXECUTOR = 0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08;

    uint64 internal constant FUND = 1_000e6; // 1,000 cUSDCMock (6 decimals)

    address internal owner;
    uint256 internal ownerKey;
    address internal agent;
    uint256 internal agentKey;
    address internal merchant;
    uint256 internal merchantKey;
    address internal outsider;
    uint256 internal outsiderKey;

    SpikePay internal spike;
    bool internal forked;

    function setUp() public override {
        super.setUp();
        if (bytes(vm.envOr("BNB_SMART_CHAIN_TESTNET_RPC_URL", string(""))).length == 0) return;

        uint256 forkBlock = vm.envOr("BSC_TESTNET_FORK_BLOCK", uint256(0));
        FhevmChain memory chain = getFhevmChain("testnet", "bnb_smart_chain_testnet");
        if (forkBlock == 0) fhevm.createSelectFork(chain);
        else fhevm.createSelectFork(chain, forkBlock);
        forked = true;

        (owner, ownerKey) = makeAddrAndKey("owner");
        (agent, agentKey) = makeAddrAndKey("agent");
        (merchant, merchantKey) = makeAddrAndKey("merchant");
        (outsider, outsiderKey) = makeAddrAndKey("outsider");

        // The confidential total supply was computed on chain before the fork: its cleartext is unknown to the
        // cleartext stack. State it (any value that does not overflow works; use the public inferred supply).
        euint64 supply = CUSDC.confidentialTotalSupply();
        (bool ok, bytes memory ret) = address(CUSDC).staticcall(abi.encodeWithSignature("inferredTotalSupply()"));
        require(ok, "inferredTotalSupply");
        forkUnknown(supply, uint64(abi.decode(ret, (uint256))));

        // Owner: mint USDCMock (open mint), wrap into cUSDCMock.
        vm.startPrank(owner);
        USDC.mint(owner, FUND);
        USDC.approve(address(CUSDC), FUND);
        CUSDC.wrap(owner, FUND);
        vm.stopPrank();

        spike = new SpikePay(CUSDC, owner, agent);

        vm.prank(owner);
        CUSDC.setOperator(address(spike), uint48(block.timestamp + 30 days));
    }

    // ------------------------------------------------------------------------------------------------------------
    // A7: config contract for chain 97
    // ------------------------------------------------------------------------------------------------------------

    function test_A7_bscConfigResolvesChain97Stack() public {
        vm.skip(!forked);
        assertEq(block.chainid, 97);
        // SpikePay inherits ZamaBscConfig: its stored coprocessor config must be the real chain-97 stack.
        assertEq(getFhevmCoprocessorConfigOf(address(spike)).acl, ACL, "acl");
        assertEq(getFhevmCoprocessorConfigOf(address(spike)).executor, EXECUTOR, "executor");
        assertEq(getFhevmCoprocessorConfigOf(address(spike)).kmsVerifier, 0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB);
        // MultiChain getter agrees.
        assertEq(ZamaConfig.getCoprocessorConfig().ACLAddress, ACL);
    }

    function test_A7_ethereumConfigRevertsOnChain97() public {
        vm.skip(!forked);
        vm.expectRevert(ZamaConfig.ZamaProtocolUnsupported.selector);
        new EthConfigProbe();
    }

    // ------------------------------------------------------------------------------------------------------------
    // A1, A2, A3, A5 on the minimal path
    // ------------------------------------------------------------------------------------------------------------

    function _encAmountAndCap(uint64 amount, uint64 cap)
        internal
        returns (externalEuint64 a, externalEuint64 c, bytes memory proof)
    {
        // A5: ONE input proof carrying two euint64 values, encrypted by the agent for the spike contract.
        EncryptedInput memory e = encryptValues(tvUint64(amount), tvUint64(cap), address(spike), agent);
        assertEq(e.length(), 2, "two handles under one proof");
        return (e.externalEuint64At(0), e.externalEuint64At(1), e.inputProof());
    }

    function test_A1_A2_A5_inCapPaymentMovesFunds() public {
        vm.skip(!forked);
        (externalEuint64 a, externalEuint64 c, bytes memory proof) = _encAmountAndCap(25e6, 100e6);

        vm.prank(agent);
        euint64 transferred = spike.pay(merchant, a, c, proof);

        // A1: `spent = spent + transferred` executed inside pay(), so the token granted the spike access to it.
        assertEq(decrypt(spike.spent(), address(spike), ownerKey), 25e6, "owner reads spent");
        // A2: the merchant (the `to` of the transfer) can decrypt `transferred` through the token, with no grant
        // from the spike contract.
        assertEq(decrypt(transferred, address(CUSDC), merchantKey), 25e6, "merchant reads transferred");
        assertTrue(IACL(ACL).persistAllowed(euint64.unwrap(transferred), merchant), "persistent ACL for merchant");
        assertTrue(IACL(ACL).persistAllowed(euint64.unwrap(transferred), owner), "persistent ACL for owner (from)");
        assertTrue(IACL(ACL).persistAllowed(euint64.unwrap(transferred), address(CUSDC)), "token keeps access");
        assertFalse(IACL(ACL).persistAllowed(euint64.unwrap(transferred), address(spike)), "spike: transient only");
        assertFalse(IACL(ACL).persistAllowed(euint64.unwrap(transferred), agent), "agent has no access by default");

        // Balances moved.
        assertEq(decrypt(CUSDC.confidentialBalanceOf(merchant), address(CUSDC), merchantKey), 25e6);
        assertEq(decrypt(CUSDC.confidentialBalanceOf(owner), address(CUSDC), ownerKey), FUND - 25e6);
    }

    function test_A1_overCapPaymentMovesZeroWithoutRevert() public {
        vm.skip(!forked);
        (externalEuint64 a, externalEuint64 c, bytes memory proof) = _encAmountAndCap(250e6, 100e6);

        vm.prank(agent);
        euint64 transferred = spike.pay(merchant, a, c, proof);

        assertEq(decrypt(transferred, address(CUSDC), merchantKey), 0, "nothing moved");
        assertEq(decrypt(spike.spent(), address(spike), ownerKey), 0, "spent unchanged");
        assertEq(decrypt(CUSDC.confidentialBalanceOf(owner), address(CUSDC), ownerKey), FUND);
    }

    function test_A1_insufficientOwnerBalanceMovesZero() public {
        vm.skip(!forked);
        // Within the cap, but larger than the owner's balance: the token itself moves an encrypted zero.
        (externalEuint64 a, externalEuint64 c, bytes memory proof) = _encAmountAndCap(FUND + 1, type(uint64).max);

        vm.prank(agent);
        euint64 transferred = spike.pay(merchant, a, c, proof);

        assertEq(decrypt(transferred, address(CUSDC), merchantKey), 0);
        assertEq(decrypt(spike.spent(), address(spike), ownerKey), 0, "spent adds what moved, not what was asked");
    }

    function test_A3_withoutTransientGrantTokenReverts() public {
        vm.skip(!forked);
        (externalEuint64 a, externalEuint64 c, bytes memory proof) = _encAmountAndCap(25e6, 100e6);

        vm.prank(agent);
        try spike.payWithoutTokenAllow(merchant, a, c, proof) {
            fail("expected a revert without FHE.allowTransient(approved, token)");
        } catch (bytes memory err) {
            assertEq(bytes4(err), IFHEVMExecutor.ACLNotAllowed.selector, "ACLNotAllowed from the executor");
            (, address account) = abi.decode(_stripSelector(err), (bytes32, address));
            assertEq(account, address(CUSDC), "the token is the account that lacks access");
            emit log_named_bytes("A3 revert data", err);
        }
    }

    function test_A3_tokenRejectsHandleTheCallerCannotUse() public {
        vm.skip(!forked);
        // The token's own guard: an operator that passes a handle it has no access to gets
        // ERC7984UnauthorizedUseOfEncryptedAmount (checked before the operator check).
        euint64 balance = CUSDC.confidentialBalanceOf(owner);
        vm.prank(address(spike));
        vm.expectRevert(
            abi.encodeWithSignature(
                "ERC7984UnauthorizedUseOfEncryptedAmount(bytes32,address)", euint64.unwrap(balance), address(spike)
            )
        );
        CUSDC.confidentialTransferFrom(owner, merchant, balance);
    }

    function test_operatorRequired() public {
        vm.skip(!forked);
        vm.prank(owner);
        CUSDC.setOperator(address(spike), 0); // revoke (until = 0 is in the past)
        (externalEuint64 a, externalEuint64 c, bytes memory proof) = _encAmountAndCap(25e6, 100e6);
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSignature("ERC7984UnauthorizedSpender(address,address)", owner, address(spike))
        );
        spike.pay(merchant, a, c, proof);
    }

    function test_A5_proofIsBoundToSender() public {
        vm.skip(!forked);
        // Two values encrypted for (spike, outsider), then sent by the agent: the input verifier must refuse.
        EncryptedInput memory e = encryptValues(tvUint64(25e6), tvUint64(100e6), address(spike), outsider);
        externalEuint64 a = e.externalEuint64At(0);
        externalEuint64 c = e.externalEuint64At(1);
        bytes memory proof = e.inputProof();
        vm.prank(agent);
        try spike.pay(merchant, a, c, proof) {
            fail("a proof made for another user must be refused");
        } catch (bytes memory err) {
            emit log_named_bytes("A5 wrong-sender revert data", err);
            assertGt(err.length, 0);
        }
    }

    /// FINDING (handle collision): handles are derived deterministically from (operation, operands, chain), not from
    /// the calling contract. When the merchant's balance and `spent` are both uninitialised, the token computes
    /// `add(asEuint64(0), transferred)` for the merchant's new balance and SpikePay computes the very same
    /// `add(asEuint64(0), transferred)` for `spent`. Both get the SAME handle, so they share ACL entries: the token's
    /// `FHE.allow(newBalance, merchant)` also lets the merchant decrypt SpikePay's `spent`, and SpikePay's
    /// `FHE.allow(spent, owner)` lets the owner decrypt the merchant's balance. The values are equal by construction,
    /// so no new value leaks, but the equality is public and per-handle ACL assumptions break.
    function test_finding_spentCollidesWithFreshMerchantBalance() public {
        vm.skip(!forked);
        (externalEuint64 a, externalEuint64 c, bytes memory proof) = _encAmountAndCap(25e6, 100e6);
        vm.prank(agent);
        spike.pay(merchant, a, c, proof);
        euint64 spentHandle = spike.spent();
        euint64 merchantBalance = CUSDC.confidentialBalanceOf(merchant);

        emit log_named_bytes32("spent handle", euint64.unwrap(spentHandle));
        emit log_named_bytes32("merchant balance handle", euint64.unwrap(merchantBalance));
        assertEq(euint64.unwrap(spentHandle), euint64.unwrap(merchantBalance), "same handle");
        assertTrue(IACL(ACL).persistAllowed(euint64.unwrap(spentHandle), merchant), "merchant on spent via token");
        assertEq(this.decryptExternally(spentHandle, address(spike), merchantKey), 25e6, "merchant reads spent");
        assertEq(this.decryptExternally(merchantBalance, address(CUSDC), ownerKey), 25e6, "owner reads merchant bal");
    }

    function test_negativeACL_outsiderAgentMerchantCannotDecrypt() public {
        vm.skip(!forked);
        // Give the merchant a prior balance so its next balance handle cannot collide with `spent` (see above).
        vm.startPrank(merchant);
        USDC.mint(merchant, 1e6);
        USDC.approve(address(CUSDC), 1e6);
        CUSDC.wrap(merchant, 1e6);
        vm.stopPrank();

        (externalEuint64 a, externalEuint64 c, bytes memory proof) = _encAmountAndCap(25e6, 100e6);
        vm.prank(agent);
        euint64 transferred = spike.pay(merchant, a, c, proof);
        euint64 spentHandle = spike.spent();
        assertTrue(euint64.unwrap(spentHandle) != euint64.unwrap(CUSDC.confidentialBalanceOf(merchant)));

        // Positive controls first, so the negatives below fail for the right reason.
        assertEq(this.decryptExternally(transferred, address(CUSDC), merchantKey), 25e6);
        assertEq(this.decryptExternally(spentHandle, address(spike), ownerKey), 25e6);

        _assertCannotDecrypt(transferred, address(CUSDC), outsiderKey, "outsider on transferred");
        _assertCannotDecrypt(spentHandle, address(spike), agentKey, "agent on spent");
        _assertCannotDecrypt(spentHandle, address(spike), merchantKey, "merchant on spent");
    }

    function _assertCannotDecrypt(euint64 h, address c, uint256 key, string memory what) internal {
        try this.decryptExternally(h, c, key) returns (uint64 clear) {
            emit log_named_uint(string.concat("UNEXPECTED decrypt succeeded: ", what), clear);
            fail(string.concat("decrypt should have been refused: ", what));
        } catch (bytes memory err) {
            emit log_named_bytes(string.concat("refused as expected: ", what), err);
        }
    }

    function decryptExternally(euint64 h, address c, uint256 key) external returns (uint64) {
        return decrypt(h, c, key);
    }

    // ------------------------------------------------------------------------------------------------------------
    // A4 and A5 on the PLAN 6.3 path
    // ------------------------------------------------------------------------------------------------------------

    function _setCaps(uint64 perTx, uint64 period) internal {
        EncryptedInput memory e = encryptValues(tvUint64(perTx), tvUint64(period), address(spike), owner);
        vm.prank(owner);
        spike.setCaps(e.externalEuint64At(0), e.externalEuint64At(1), e.inputProof());
    }

    function _payFull(uint64 amount) internal returns (euint64 transferred) {
        (externalEuint64 a, bytes memory proof) = encryptUint64(amount, address(spike), agent);
        vm.prank(agent);
        transferred = spike.payFull(merchant, a, proof);
    }

    function test_A4_A5_fullPathCapsAndPeriod() public {
        vm.skip(!forked);
        _setCaps(50e6, 120e6); // per-tx 50, period 120
        assertEq(decrypt(spike.perTxCap(), address(spike), ownerKey), 50e6, "A5 owner-side: value 0");
        assertEq(decrypt(spike.periodCap(), address(spike), ownerKey), 120e6, "A5 owner-side: value 1");

        assertEq(decrypt(_payFull(40e6), address(CUSDC), merchantKey), 40e6, "in caps");
        assertEq(decrypt(_payFull(60e6), address(CUSDC), merchantKey), 0, "over per-tx cap");
        assertEq(decrypt(_payFull(50e6), address(CUSDC), merchantKey), 50e6, "in caps, period now 90");
        assertEq(decrypt(_payFull(40e6), address(CUSDC), merchantKey), 0, "over period room (30 left)");
        assertEq(decrypt(_payFull(30e6), address(CUSDC), merchantKey), 30e6, "exactly the room");

        assertEq(decrypt(spike.spentInPeriod(), address(spike), ownerKey), 120e6);
        assertEq(decrypt(spike.lifetimeSpent(), address(spike), ownerKey), 120e6);
        // payFull grants the agent its own receipt.
        assertEq(decrypt(spike.lastTransferred(), address(CUSDC), agentKey), 30e6, "agent reads transferred");
    }

    function test_A4_hcuAndGas_minimalPath() public {
        vm.skip(!forked);
        (externalEuint64 a, externalEuint64 c, bytes memory proof) = _encAmountAndCap(25e6, 100e6);
        resetHCU();
        vm.prank(agent);
        spike.pay(merchant, a, c, proof);
        uint256 gas = vm.lastCallGas().gasTotalUsed;
        FhevmHCUMeter memory m = lastHCU();
        emit log_named_uint("pay(): HCU transaction", m.transaction);
        emit log_named_uint("pay(): HCU max depth", m.maxHandle);
        emit log_named_uint("pay(): gas (fork, cleartext host code)", gas);
        assertLe(m.transaction, 20_000_000);
        assertLe(m.maxHandle, 5_000_000);
    }

    function test_A4_hcuAndGas_fullPath() public {
        vm.skip(!forked);
        _setCaps(50e6, 120e6);
        _payFull(10e6); // warm the merchant balance and the period accumulators
        (externalEuint64 a, bytes memory proof) = encryptUint64(20e6, address(spike), agent);
        resetHCU();
        vm.prank(agent);
        spike.payFull(merchant, a, proof);
        uint256 gas = vm.lastCallGas().gasTotalUsed;
        FhevmHCUMeter memory m = lastHCU();
        emit log_named_uint("payFull(): HCU transaction", m.transaction);
        emit log_named_uint("payFull(): HCU max depth", m.maxHandle);
        emit log_named_uint("payFull(): gas (fork, cleartext host code)", gas);
        assertLe(m.transaction, 20_000_000);
        assertLe(m.maxHandle, 5_000_000);
    }

    function _stripSelector(bytes memory err) internal pure returns (bytes memory out) {
        out = new bytes(err.length - 4);
        for (uint256 i = 0; i < out.length; i++) out[i] = err[i + 4];
    }
}
