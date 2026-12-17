// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {EncryptedInput} from "@fhevm/forge/LibEncryptedInput.sol";
import {IACL} from "@fhevm/forge/interfaces/IACL.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";

import {Stipend} from "../../src/Stipend.sol";
import {IERC7984Legacy} from "../../src/interfaces/IERC7984Legacy.sol";
import {MockConfidentialToken, MockUSDC} from "../mocks/MockConfidentialToken.sol";

/// @notice Shared setup for the unit tests. Runs on the in-memory cleartext FHEVM stack of `@fhevm/forge`
///         (chain id 31337, no RPC): the ACL, executor, input verifier and KMS verifier enforce the same permission
///         checks as the protocol, with cleartext values. The token is `MockConfidentialToken`, a double of the
///         deployed cUSDCMock; fork tests in test/fork run the same flows against the real token bytecode.
abstract contract StipendTestBase is TestFhevm {
    uint64 internal constant FUND = 1_000e6;
    uint32 internal constant DAY = 1 days;

    MockUSDC internal usdc;
    MockConfidentialToken internal token;
    Stipend internal stipend;
    address internal acl;

    address internal owner;
    uint256 internal ownerKey;
    address internal agent;
    uint256 internal agentKey;
    address internal merchant;
    uint256 internal merchantKey;
    address internal merchant2;
    uint256 internal merchant2Key;
    address internal viewer;
    uint256 internal viewerKey;
    address internal outsider;
    uint256 internal outsiderKey;

    uint256 internal invoiceNonce;

    function setUp() public virtual override {
        super.setUp();
        (owner, ownerKey) = makeAddrAndKey("owner");
        (agent, agentKey) = makeAddrAndKey("agent");
        (merchant, merchantKey) = makeAddrAndKey("merchant");
        (merchant2, merchant2Key) = makeAddrAndKey("merchant2");
        (viewer, viewerKey) = makeAddrAndKey("viewer");
        (outsider, outsiderKey) = makeAddrAndKey("outsider");

        usdc = new MockUSDC();
        token = new MockConfidentialToken(usdc);
        stipend = new Stipend(IERC7984Legacy(address(token)));
        acl = getFhevmCoprocessorConfigOf(address(stipend)).acl;

        _fund(owner, FUND);
        vm.prank(owner);
        token.setOperator(address(stipend), uint48(block.timestamp + 365 days));
    }

    // -- helpers ------------------------------------------------------------------------------------------------------

    function _fund(address who, uint64 amount) internal {
        usdc.mint(who, amount);
        vm.startPrank(who);
        usdc.approve(address(token), amount);
        token.wrap(who, amount);
        vm.stopPrank();
    }

    function _encCaps(uint64 perTx, uint64 period, address user)
        internal
        returns (externalEuint64 a, externalEuint64 b, bytes memory proof)
    {
        EncryptedInput memory e = encryptValues(tvUint64(perTx), tvUint64(period), address(stipend), user);
        return (e.externalEuint64At(0), e.externalEuint64At(1), e.inputProof());
    }

    function _create(uint64 perTx, uint64 period) internal returns (uint256 id) {
        return _createFull(owner, agent, perTx, period, DAY, uint48(block.timestamp + 30 days), 100);
    }

    function _createFull(
        address who,
        address agent_,
        uint64 perTx,
        uint64 period,
        uint32 periodLength,
        uint48 expiry,
        uint16 maxPayments
    ) internal returns (uint256 id) {
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(perTx, period, who);
        vm.prank(who);
        id = stipend.createAllowance(agent_, a, b, proof, periodLength, expiry, maxPayments);
    }

    function _updateCaps(uint256 id, uint64 perTx, uint64 period) internal {
        (externalEuint64 a, externalEuint64 b, bytes memory proof) = _encCaps(perTx, period, owner);
        vm.prank(owner);
        stipend.updateCaps(id, a, b, proof);
    }

    function _nextInvoice() internal returns (bytes32) {
        return keccak256(abi.encode("invoice", ++invoiceNonce));
    }

    function _pay(uint256 id, uint64 amount) internal returns (euint64) {
        return _payTo(id, agent, merchant, amount, _nextInvoice());
    }

    function _payTo(uint256 id, address agent_, address merchant_, uint64 amount, bytes32 invoiceId)
        internal
        returns (euint64 transferred)
    {
        (externalEuint64 h, bytes memory proof) = encryptUint64(amount, address(stipend), agent_);
        vm.prank(agent_);
        transferred = stipend.pay(id, merchant_, h, proof, invoiceId);
    }

    function _caps(uint256 id) internal view returns (euint64 perTx, euint64 period) {
        (perTx, period,,) = stipend.getEncryptedState(id);
    }

    function _spent(uint256 id) internal view returns (euint64 spent, euint64 lifetime) {
        (,, spent, lifetime) = stipend.getEncryptedState(id);
    }

    function _persist(euint64 h, address who) internal view returns (bool) {
        return IACL(acl).persistAllowed(euint64.unwrap(h), who);
    }

    function _balance(address who) internal returns (uint64) {
        euint64 b = token.confidentialBalanceOf(who);
        return euint64.unwrap(b) == bytes32(0) ? 0 : plaintextOf(b);
    }

    /// @dev External so that a refused decryption can be caught with try/catch.
    function decryptExternally(euint64 h, address contractAddress, uint256 key) external returns (uint64) {
        return decrypt(h, contractAddress, key);
    }

    function _canDecrypt(euint64 h, address contractAddress, uint256 key) internal returns (bool) {
        try this.decryptExternally(h, contractAddress, key) returns (uint64) {
            return true;
        } catch {
            return false;
        }
    }

    function _assertDecrypts(euint64 h, address contractAddress, uint256 key, uint64 expected, string memory what)
        internal
    {
        assertEq(this.decryptExternally(h, contractAddress, key), expected, what);
    }

    /// @dev A refusal must be the KMS verifier refusing the USER (not some unrelated failure).
    function _assertRefused(euint64 h, address contractAddress, uint256 key, string memory what) internal {
        try this.decryptExternally(h, contractAddress, key) returns (uint64 clear) {
            emit log_named_uint(string.concat("UNEXPECTED decrypt: ", what), clear);
            fail(string.concat("decryption should have been refused: ", what));
        } catch (bytes memory err) {
            bytes4 sel = bytes4(err);
            bool userRefused = sel == bytes4(keccak256("CleartextErrorUserNotAuthorizedForDecrypt(bytes32,address)"));
            bool contractRefused =
                sel == bytes4(keccak256("CleartextErrorContractNotAuthorizedForDecrypt(bytes32,address)"));
            assertTrue(userRefused || contractRefused, string.concat("refused for an ACL reason: ", what));
        }
    }
}
