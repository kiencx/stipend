// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {Impl} from "@fhevm/solidity/lib/Impl.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984Legacy} from "./interfaces/IERC7984Legacy.sol";

/// @title Stipend: encrypted spending allowances for AI agents
/// @notice An owner gives an agent an allowance with two encrypted caps (per payment and per period). The agent pays
///         merchants through this contract; the caps are checked under FHE and an out-of-cap payment moves an
///         encrypted zero instead of reverting, so observers cannot tell success from failure.
///
///         Non-custodial: the funds stay in the owner's wallet. The owner makes this contract an operator of the
///         confidential token with `token.setOperator(address(stipend), until)`, and this contract pulls with
///         `confidentialTransferFrom(owner, merchant, approved)`. On the legacy ERC-7984 deployed on chain 97, an
///         operator may move ANY amount until `until`, so this contract is the only thing standing between the agent
///         and the owner's whole balance. Keep `until` short and use a dedicated spending wallet.
///
///         No proxy, no global admin, no upgrade path. Each allowance belongs to the address that created it.
///
/// @dev ACL and decryption contexts (see contracts/README.md for the full table):
///      - `perTxCap`, `periodCap`, `spentInPeriod`, `lifetimeSpent` are held persistently by this contract and are
///        granted to the owner and to the viewers current at the time the handle is created. They are user-decrypted
///        with THIS contract as `contractAddress`.
///      - `transferred` (one payment's receipt) is created by the token, which grants itself, `from` (owner) and `to`
///        (merchant). This contract grants the agent and the current viewers. This contract does NOT keep persistent
///        access to it, so it is user-decrypted with the TOKEN as `contractAddress`.
///      The agent is never granted a cap. That is the headline property and the reason caps can only come from the
///      owner.
///
///      Handle derivation (found in the feasibility spike, refined in an internal security review; see
///      docs/fhevm-spike.md and docs/security-review.md): a binary operation's result handle is keccak256 over
///      (operation, operands, scalar flag, ACL address, chain id, previous block hash, block.timestamp), not over
///      the calling contract. All of it is public, so anyone can compute in advance the handle an operation will
///      produce in a block, and two contracts that compute the same operation on the same
///      operands in the same block get the same handle and therefore share ACL entries. Knowing a handle grants no
///      access to it. Mitigations here:
///      - every accumulator chain starts from a per-allowance zero `sub(periodCap, periodCap)`. Anyone can predict
///        its bytes, but only holders of `periodCap` (this contract, the owner, viewers) can make the executor
///        compute it and so receive ACL access to it; no one else can obtain access to a handle equal to an
///        accumulator;
///      - accumulators are written `add(transferred, acc)`, amount first, while the token writes
///        `add(balance, transferred)` (a second, independent guard; pinned by a test);
///      - `_checkTransferred` refuses any returned "receipt" the token does not hold persistently, which excludes
///        every intermediate of `pay` (they are computable, but the token cannot get access to them).
///      Handle equality itself is public.
contract Stipend is ZamaBscConfig {
    // -----------------------------------------------------------------------------------------------------------------
    // Types and storage
    // -----------------------------------------------------------------------------------------------------------------

    /// @notice Maximum number of viewers (auditors) per allowance.
    uint256 public constant MAX_VIEWERS = 3;

    /// @notice The one confidential token this deployment pays with. Pinned at construction: a token chosen per
    ///         allowance could return a handle that belongs to another allowance, which this contract would then
    ///         share with an agent.
    IERC7984Legacy public immutable token;

    /// @dev Field order packs into two slots of public data plus four encrypted handles and the viewer array.
    struct Allowance {
        // slot 0
        address owner; // the creator (msg.sender at createAllowance); never a parameter
        uint48 periodStart; // start of the current period, aligned to whole periods since creation
        uint48 expiry; // first timestamp at which the allowance is no longer usable
        // slot 1
        address agent;
        uint32 periodLength; // seconds
        uint16 maxPaymentsPerPeriod; // public rate limit, also counts zero-amount (refused) payments
        uint16 paymentsInPeriod;
        bool paused;
        bool revoked; // terminal
        bool allowlistEnabled;
        bool tripwire; // public: whether a refused payment locks the rest of the period (see `setTripwire`)
        // encrypted state
        euint64 perTxCap;
        euint64 periodCap;
        euint64 spentInPeriod;
        euint64 lifetimeSpent;
        address[] viewers;
        ebool armed; // tripwire state: true until a payment in this period is refused by a cap; set while `tripwire`
    }

    /// @notice Public view of an allowance (everything except the encrypted handles and the viewers).
    struct AllowanceInfo {
        address owner;
        address agent;
        uint48 periodStart;
        uint48 expiry;
        uint32 periodLength;
        uint16 maxPaymentsPerPeriod;
        uint16 paymentsInPeriod;
        bool paused;
        bool revoked;
        bool allowlistEnabled;
        /// @dev True when the stored period has ended: the next `pay` starts a new period, so `paymentsInPeriod`
        ///      and the `spentInPeriod` handle describe the previous period until then.
        bool periodElapsed;
    }

    mapping(uint256 id => Allowance) private _allowances;
    mapping(uint256 id => mapping(address merchant => bool)) private _merchantAllowed;
    mapping(uint256 id => mapping(address merchant => mapping(bytes32 invoiceId => bool))) private _invoiceUsed;

    /// @notice Id the next allowance will get. Ids start at 1; 0 is never a valid allowance.
    uint256 public nextAllowanceId = 1;

    /// @dev Transient-storage slot of the reentrancy lock.
    bytes32 private constant _LOCK_SLOT = keccak256("stipend.reentrancy.lock");

    // -----------------------------------------------------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------------------------------------------------

    event AllowanceCreated(
        uint256 indexed id,
        address indexed owner,
        address indexed agent,
        uint32 periodLength,
        uint48 expiry,
        uint16 maxPaymentsPerPeriod,
        euint64 perTxCap,
        euint64 periodCap,
        uint256 gasForwarded
    );
    event CapsUpdated(uint256 indexed id, euint64 perTxCap, euint64 periodCap);
    event MerchantSet(uint256 indexed id, address indexed merchant, bool allowed);
    event AllowlistEnabledSet(uint256 indexed id, bool enabled);
    event Paused(uint256 indexed id);
    event Unpaused(uint256 indexed id);
    event Revoked(uint256 indexed id);
    event ViewerAdded(uint256 indexed id, address indexed viewer);
    event ViewerRemoved(uint256 indexed id, address indexed viewer);
    event PeriodStarted(uint256 indexed id, uint48 periodStart);
    /// @notice The owner turned the tripwire on or off. Turning it on (re)arms it.
    event TripwireSet(uint256 indexed id, bool enabled);
    /// @notice The owner re-armed the tripwire for the rest of the current period.
    event TripwireRearmed(uint256 indexed id);
    /// @notice One payment attempt. `transferred` is the amount that actually moved (an encrypted zero when a cap
    ///         or the owner's balance refused it). Merchants verify `stipend`, `merchant`, `invoiceId` and decrypt
    ///         `transferred` with the token as the decryption context.
    event Payment(
        uint256 indexed id,
        address indexed merchant,
        bytes32 indexed invoiceId,
        euint64 transferred,
        uint16 paymentIndex
    );

    // -----------------------------------------------------------------------------------------------------------------
    // Errors
    // -----------------------------------------------------------------------------------------------------------------

    error ZeroAddress();
    error UnknownAllowance(uint256 id);
    error NotOwner(uint256 id, address caller);
    error NotAgent(uint256 id, address caller);
    error InvalidAgent(address agent);
    error InvalidPeriodLength();
    error InvalidExpiry(uint48 expiry);
    error InvalidMaxPayments();
    error AllowanceRevoked(uint256 id);
    error AllowancePaused(uint256 id);
    error AllowanceNotPaused(uint256 id);
    error TripwireNotEnabled(uint256 id);
    error AllowanceExpired(uint256 id, uint48 expiry);
    error InvalidMerchant(address merchant);
    error MerchantNotAllowed(uint256 id, address merchant);
    error InvoiceAlreadyUsed(uint256 id, address merchant, bytes32 invoiceId);
    error PaymentLimitReached(uint256 id, uint16 maxPaymentsPerPeriod);
    error LengthMismatch();
    error InvalidViewer(address viewer);
    error ViewerAlreadyAdded(address viewer);
    error ViewerNotFound(address viewer);
    error TooManyViewers();
    error GasForwardFailed();
    error Reentrancy();
    /// @notice An encrypted input resolved to a handle this contract already holds persistently (a cap or an
    ///         accumulator of some allowance). Accepting it would let the caller re-share or reuse that handle.
    error HandleAlreadyHeld(bytes32 handle);
    /// @notice The token returned a `transferred` handle this contract cannot use, or one it already holds
    ///         persistently. Both mean the token did not return a fresh receipt for this payment.
    error UntrustedTransferred(bytes32 handle);

    // -----------------------------------------------------------------------------------------------------------------
    // Modifiers
    // -----------------------------------------------------------------------------------------------------------------

    modifier nonReentrant() {
        bytes32 slot = _LOCK_SLOT;
        bool locked;
        assembly ("memory-safe") {
            locked := tload(slot)
        }
        if (locked) revert Reentrancy();
        assembly ("memory-safe") {
            tstore(slot, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(slot, 0)
        }
    }

    /// @param token_ The confidential token (on chain 97: cUSDCMock proxy 0xbD875FBC6048461f703691793049Da082CeF9e78).
    constructor(IERC7984Legacy token_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Owner: create and manage
    // -----------------------------------------------------------------------------------------------------------------

    /// @notice Create an allowance for `agent`. The caller becomes its owner. Any `msg.value` is forwarded to the
    ///         agent as gas money.
    /// @dev Both caps travel under one input proof made by the owner for this contract. The owner must separately call
    ///      `token.setOperator(address(this), until)`; without it every `pay` reverts in the token.
    /// @param agent The address allowed to call `pay`; immutable for this allowance. Must differ from the owner, so
    ///        the owner's grants never reach it.
    /// @param encPerTxCap Encrypted cap on a single payment.
    /// @param encPeriodCap Encrypted budget per period.
    /// @param inputProof Proof for both encrypted values.
    /// @param periodLength Period length in seconds (> 0). Periods are aligned to the creation time.
    /// @param expiry First timestamp at which the allowance can no longer pay. Must be in the future.
    /// @param maxPaymentsPerPeriod Public cap on payment attempts per period, refused attempts included (> 0).
    /// @return id The new allowance id.
    function createAllowance(
        address agent,
        externalEuint64 encPerTxCap,
        externalEuint64 encPeriodCap,
        bytes calldata inputProof,
        uint32 periodLength,
        uint48 expiry,
        uint16 maxPaymentsPerPeriod
    ) external payable nonReentrant returns (uint256 id) {
        if (agent == address(0)) revert ZeroAddress();
        if (agent == msg.sender || agent == address(this)) revert InvalidAgent(agent);
        if (periodLength == 0) revert InvalidPeriodLength();
        if (expiry <= block.timestamp) revert InvalidExpiry(expiry);
        if (maxPaymentsPerPeriod == 0) revert InvalidMaxPayments();

        (euint64 perTxCap, euint64 periodCap) = _importCaps(encPerTxCap, encPeriodCap, inputProof);

        // Per-allowance zero: only holders of `periodCap` (this contract, the owner) can have the executor compute
        // this handle, so no agent, merchant or token can obtain ACL access to a handle equal to an accumulator.
        // `spentInPeriod` and `lifetimeSpent` share this handle (and the handles derived from it) until the first
        // period rollover; that is expected and reveals nothing.
        euint64 zero = FHE.sub(periodCap, periodCap);

        id = nextAllowanceId++;
        Allowance storage a = _allowances[id];
        a.owner = msg.sender;
        a.agent = agent;
        a.periodStart = uint48(block.timestamp);
        a.expiry = expiry;
        a.periodLength = periodLength;
        a.maxPaymentsPerPeriod = maxPaymentsPerPeriod;
        a.perTxCap = perTxCap;
        a.periodCap = periodCap;
        a.spentInPeriod = zero;
        a.lifetimeSpent = zero;

        _grantOwnerAndViewers(a, perTxCap);
        _grantOwnerAndViewers(a, periodCap);
        _grantOwnerAndViewers(a, zero);

        emit AllowanceCreated(
            id, msg.sender, agent, periodLength, expiry, maxPaymentsPerPeriod, perTxCap, periodCap, msg.value
        );

        if (msg.value != 0) {
            (bool ok,) = agent.call{value: msg.value}("");
            if (!ok) revert GasForwardFailed();
        }
    }

    /// @notice Replace both caps. Spending already recorded in this period and lifetime is kept: lowering the period
    ///         cap below what was already spent simply leaves no room until the next period.
    function updateCaps(
        uint256 id,
        externalEuint64 encPerTxCap,
        externalEuint64 encPeriodCap,
        bytes calldata inputProof
    ) external {
        Allowance storage a = _ownedActive(id);
        (euint64 perTxCap, euint64 periodCap) = _importCaps(encPerTxCap, encPeriodCap, inputProof);
        a.perTxCap = perTxCap;
        a.periodCap = periodCap;
        _grantOwnerAndViewers(a, perTxCap);
        _grantOwnerAndViewers(a, periodCap);
        emit CapsUpdated(id, perTxCap, periodCap);
    }

    /// @notice Allow or disallow merchants. Takes effect for payments only while the allowlist is enabled.
    function setMerchants(uint256 id, address[] calldata merchants, bool[] calldata allowed) external {
        _ownedActive(id);
        if (merchants.length != allowed.length) revert LengthMismatch();
        for (uint256 i = 0; i < merchants.length; ++i) {
            if (merchants[i] == address(0)) revert ZeroAddress();
            _merchantAllowed[id][merchants[i]] = allowed[i];
            emit MerchantSet(id, merchants[i], allowed[i]);
        }
    }

    /// @notice Turn the merchant allowlist on or off.
    function setAllowlistEnabled(uint256 id, bool enabled) external {
        Allowance storage a = _ownedActive(id);
        a.allowlistEnabled = enabled;
        emit AllowlistEnabledSet(id, enabled);
    }

    /// @notice Stop payments until `unpause`.
    function pause(uint256 id) external {
        Allowance storage a = _ownedActive(id);
        if (a.paused) revert AllowancePaused(id);
        a.paused = true;
        emit Paused(id);
    }

    function unpause(uint256 id) external {
        Allowance storage a = _ownedActive(id);
        if (!a.paused) revert AllowanceNotPaused(id);
        a.paused = false;
        emit Unpaused(id);
    }

    /// @notice Turn the tripwire on or off. While it is on, the first payment in a period that a cap refuses
    ///         locks the rest of that period: every later payment in the period moves an encrypted zero, whatever
    ///         its amount. The lock is encrypted. The agent and merchants see the same zero receipts they would see
    ///         for any refusal, so they cannot tell a locked period from a payment over the cap. Only the owner and
    ///         viewers can decrypt the state (`getTripwireState`). A new period re-arms it.
    /// @dev Slows cap probing (docs/security-review.md, R3); it does not prevent it. Without it, a search over the
    ///      caps gets up to `maxPaymentsPerPeriod` answers per period; with it, at most one refusal per period. A
    ///      prober that pays rising amounts and stops at its first refusal still learns about
    ///      log2(maxPaymentsPerPeriod + 1) bits per period, so finding a cap takes about
    ///      log_(maxPaymentsPerPeriod + 1)(range) PERIODS (test_probe_*: 8 periods at 10 payments per period, against
    ///      3 without the tripwire), and the owner can see that it tripped. Strongest with a low
    ///      `maxPaymentsPerPeriod` and the allowlist on. The cost: an honest payment over the cap also locks the
    ///      period. Whether the tripwire is on is public, so an agent that knows it is on knows after its first refusal
    ///      that the rest of the period is locked; whether and when it tripped is hidden from merchants and third
    ///      parties. Turning it on arms it.
    function setTripwire(uint256 id, bool enabled) external {
        Allowance storage a = _ownedActive(id);
        a.tripwire = enabled;
        if (enabled) _rearm(a);
        emit TripwireSet(id, enabled);
    }

    /// @notice Re-arm a tripped tripwire for the rest of the current period (for example after raising a cap).
    /// @dev Public by nature: an agent that sees this call can guess the tripwire had tripped.
    function rearmTripwire(uint256 id) external {
        Allowance storage a = _ownedActive(id);
        if (!a.tripwire) revert TripwireNotEnabled(id);
        _rearm(a);
        emit TripwireRearmed(id);
    }

    /// @notice Permanently disable the allowance. Viewers can still be managed, nothing else.
    /// @dev Does NOT remove this contract as the owner's token operator (it cannot: `setOperator` acts for
    ///      msg.sender). Other allowances of the same owner keep working. To withdraw the operator entirely, the owner
    ///      calls `token.setOperator(address(stipend), 0)`.
    function revoke(uint256 id) external {
        _ownedActive(id).revoked = true;
        emit Revoked(id);
    }

    /// @notice Give `viewer` decryption access to the CURRENT caps and accumulators and to every handle created
    ///         from now on (new caps, new accumulators, future receipts). Receipts of past payments are not shared:
    ///         this contract keeps no persistent access to them (see contract notes).
    /// @dev Allowed on revoked allowances too, so an auditor can be added after the fact. The agent can never be a
    ///      viewer: that would hand it the caps.
    function addViewer(uint256 id, address viewer) external {
        Allowance storage a = _owned(id);
        if (viewer == address(0)) revert ZeroAddress();
        if (viewer == a.owner || viewer == a.agent || viewer == address(this) || viewer == address(token)) {
            revert InvalidViewer(viewer);
        }
        uint256 n = a.viewers.length;
        if (n >= MAX_VIEWERS) revert TooManyViewers();
        for (uint256 i = 0; i < n; ++i) {
            if (a.viewers[i] == viewer) revert ViewerAlreadyAdded(viewer);
        }
        a.viewers.push(viewer);
        FHE.allow(a.perTxCap, viewer);
        FHE.allow(a.periodCap, viewer);
        FHE.allow(a.spentInPeriod, viewer);
        FHE.allow(a.lifetimeSpent, viewer);
        if (FHE.isInitialized(a.armed)) FHE.allow(a.armed, viewer);
        emit ViewerAdded(id, viewer);
    }

    /// @notice Stop sharing NEW handles with `viewer`. ACL grants cannot be withdrawn: the viewer keeps access to
    ///         every handle it was granted before removal.
    function removeViewer(uint256 id, address viewer) external {
        Allowance storage a = _owned(id);
        uint256 n = a.viewers.length;
        for (uint256 i = 0; i < n; ++i) {
            if (a.viewers[i] == viewer) {
                a.viewers[i] = a.viewers[n - 1];
                a.viewers.pop();
                emit ViewerRemoved(id, viewer);
                return;
            }
        }
        revert ViewerNotFound(viewer);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Agent: pay
    // -----------------------------------------------------------------------------------------------------------------

    /// @notice Pay `merchant` an encrypted amount from the owner's balance, within the caps.
    /// @dev Public checks revert; encrypted checks never do. An amount over the per-payment cap or over the room left
    ///      in the period becomes an encrypted zero, and the token itself moves zero when the owner's balance is
    ///      short. Spending is increased by what actually moved (`transferred`), not by what was asked.
    /// @param id Allowance id.
    /// @param merchant Recipient. Must be on the allowlist when it is enabled.
    /// @param encAmount Encrypted amount, made by the agent for this contract.
    /// @param inputProof Proof for `encAmount`.
    /// @param invoiceId Merchant's invoice id; each (allowance, merchant, invoiceId) can be used once.
    /// @return transferred Encrypted amount that moved. The agent and current viewers are granted access to it; the
    ///         token has already granted the owner and the merchant.
    function pay(uint256 id, address merchant, externalEuint64 encAmount, bytes calldata inputProof, bytes32 invoiceId)
        external
        nonReentrant
        returns (euint64 transferred)
    {
        Allowance storage a = _startPayment(id, merchant, invoiceId);

        euint64 amount = FHE.fromExternal(encAmount, inputProof);
        _requireNotHeld(amount);
        euint64 approved = _approvedAmount(a, amount);

        // The token runs FHE operations on `approved`, so it needs (transient) access to it.
        FHE.allowTransient(approved, address(token));
        transferred = token.confidentialTransferFrom(a.owner, merchant, approved);
        _checkTransferred(transferred);

        _recordPayment(a, transferred);
        emit Payment(id, merchant, invoiceId, transferred, a.paymentsInPeriod);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Views
    // -----------------------------------------------------------------------------------------------------------------

    /// @notice Public fields of an allowance. Reverts for an unknown id.
    function getAllowance(uint256 id) external view returns (AllowanceInfo memory info) {
        Allowance storage a = _existing(id);
        info.owner = a.owner;
        info.agent = a.agent;
        info.periodStart = a.periodStart;
        info.expiry = a.expiry;
        info.periodLength = a.periodLength;
        info.maxPaymentsPerPeriod = a.maxPaymentsPerPeriod;
        info.paymentsInPeriod = a.paymentsInPeriod;
        info.paused = a.paused;
        info.revoked = a.revoked;
        info.allowlistEnabled = a.allowlistEnabled;
        info.periodElapsed = block.timestamp - a.periodStart >= a.periodLength;
    }

    /// @notice Encrypted handles of an allowance. Decrypt with THIS contract as the decryption context; only the
    ///         owner and the viewers current when each handle was created can.
    function getEncryptedState(uint256 id)
        external
        view
        returns (euint64 perTxCap, euint64 periodCap, euint64 spentInPeriod, euint64 lifetimeSpent)
    {
        Allowance storage a = _existing(id);
        return (a.perTxCap, a.periodCap, a.spentInPeriod, a.lifetimeSpent);
    }

    /// @notice Whether the tripwire is on (public) and its encrypted state: true while armed, false once a payment in
    ///         the current period was refused by a cap. Decrypt with THIS contract as the decryption context; only
    ///         the owner and viewers can. The handle is zero while the tripwire has never been turned on. After it is
    ///         turned off, the handle stays non-zero but stale: it is not updated while `enabled` is false. While
    ///         `periodElapsed`, it still describes the previous period.
    function getTripwireState(uint256 id) external view returns (bool enabled, ebool armed) {
        Allowance storage a = _existing(id);
        return (a.tripwire, a.armed);
    }

    function getViewers(uint256 id) external view returns (address[] memory) {
        return _existing(id).viewers;
    }

    function isMerchantAllowed(uint256 id, address merchant) external view returns (bool) {
        return _merchantAllowed[id][merchant];
    }

    function isInvoiceUsed(uint256 id, address merchant, bytes32 invoiceId) external view returns (bool) {
        return _invoiceUsed[id][merchant][invoiceId];
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Internals
    // -----------------------------------------------------------------------------------------------------------------

    function _existing(uint256 id) private view returns (Allowance storage a) {
        a = _allowances[id];
        if (a.owner == address(0)) revert UnknownAllowance(id);
    }

    function _owned(uint256 id) private view returns (Allowance storage a) {
        a = _existing(id);
        if (msg.sender != a.owner) revert NotOwner(id, msg.sender);
    }

    function _ownedActive(uint256 id) private view returns (Allowance storage a) {
        a = _owned(id);
        if (a.revoked) revert AllowanceRevoked(id);
    }

    /// @dev Caps come only from the owner's encrypted input. With a non-empty proof the input verifier binds the
    ///      handles to (this contract, msg.sender). With an EMPTY proof `FHE.fromExternal` accepts any handle
    ///      `msg.sender` is allowed on; `_requireNotHeld` refuses the ones this contract already holds (another
    ///      allowance's caps or spending), and `FHE.allowThis` reverts on any handle this contract cannot use.
    function _importCaps(externalEuint64 encPerTxCap, externalEuint64 encPeriodCap, bytes calldata inputProof)
        private
        returns (euint64 perTxCap, euint64 periodCap)
    {
        perTxCap = FHE.fromExternal(encPerTxCap, inputProof);
        periodCap = FHE.fromExternal(encPeriodCap, inputProof);
        _requireNotHeld(perTxCap);
        _requireNotHeld(periodCap);
    }

    function _requireNotHeld(euint64 h) private view {
        if (Impl.persistAllowed(euint64.unwrap(h), address(this))) revert HandleAlreadyHeld(euint64.unwrap(h));
    }

    /// @dev Second line of defence behind the pinned token (which is upgradeable). An honest receipt is a handle the
    ///      TOKEN holds persistently (its `_update` calls `allowThis(transferred)`) and this contract holds only
    ///      transiently. Refused before anything is added or granted to the agent:
    ///      - the zero handle;
    ///      - any handle the token does not hold persistently. This covers every intermediate of `pay` that this
    ///        contract holds transiently (`min(spent, periodCap)`, `room`, the rollover zero, the `le`/`and`
    ///        booleans, the amount): their handles are computable from public data, but the token cannot obtain ACL
    ///        access to them, because this contract grants the token nothing except `approved`, whose value the
    ///        agent learns from an honest receipt anyway;
    ///      - any handle this contract already holds persistently (a cap or an accumulator of some allowance);
    ///      - a handle this contract cannot use.
    ///      A handle of another type (not an euint64) is not refused here; the executor refuses it at the first
    ///      `FHE.add` in `_recordPayment`, so such a payment still reverts.
    ///      `internal virtual` only so test harnesses can show what happens without it; the deployed contract is
    ///      final and non-upgradeable.
    function _checkTransferred(euint64 transferred) internal view virtual {
        bytes32 h = euint64.unwrap(transferred);
        if (
            h == bytes32(0) || !Impl.persistAllowed(h, address(token)) || Impl.persistAllowed(h, address(this))
                || !FHE.isAllowed(transferred, address(this))
        ) {
            revert UntrustedTransferred(h);
        }
    }

    /// @dev Every public check of `pay`, then the invoice mark, the period rollover and the payment counter.
    ///      Nothing here depends on an encrypted value.
    function _startPayment(uint256 id, address merchant, bytes32 invoiceId) private returns (Allowance storage a) {
        a = _allowances[id];
        if (a.owner == address(0)) revert UnknownAllowance(id);
        if (msg.sender != a.agent) revert NotAgent(id, msg.sender);
        if (a.revoked) revert AllowanceRevoked(id);
        if (a.paused) revert AllowancePaused(id);
        if (block.timestamp >= a.expiry) revert AllowanceExpired(id, a.expiry);
        if (merchant == address(0) || merchant == address(this)) revert InvalidMerchant(merchant);
        if (a.allowlistEnabled && !_merchantAllowed[id][merchant]) revert MerchantNotAllowed(id, merchant);
        if (_invoiceUsed[id][merchant][invoiceId]) revert InvoiceAlreadyUsed(id, merchant, invoiceId);
        _invoiceUsed[id][merchant][invoiceId] = true;

        // Period rollover, aligned to whole periods since creation.
        uint256 elapsed = block.timestamp - a.periodStart;
        if (elapsed >= a.periodLength) {
            uint48 newStart = uint48(a.periodStart + elapsed - (elapsed % a.periodLength));
            a.periodStart = newStart;
            a.paymentsInPeriod = 0;
            // Fresh per-allowance zero. It is an intermediate: `_recordPayment` stores and grants the sum.
            a.spentInPeriod = FHE.sub(a.periodCap, a.periodCap);
            // Fresh per-allowance true, also an intermediate: `_approvedAmount` stores and grants the next state.
            if (a.tripwire) a.armed = FHE.eq(a.periodCap, a.periodCap);
            emit PeriodStarted(id, newStart);
        }
        if (a.paymentsInPeriod >= a.maxPaymentsPerPeriod) revert PaymentLimitReached(id, a.maxPaymentsPerPeriod);
        ++a.paymentsInPeriod;
    }

    /// @dev approved = amount if (amount <= perTxCap && amount <= room) else 0, with
    ///      room = periodCap - min(spentInPeriod, periodCap). The `min` makes `room` saturate at 0 when the owner
    ///      lowered the period cap below what was already spent, so the subtraction never wraps.
    ///      With the tripwire on, ok = armed && withinCaps and the new `armed` is that same `ok`: one refusal keeps
    ///      `armed` false (and every later `ok` false) until a new period or `rearmTripwire`. One extra `and`; the
    ///      stored handle changes on every payment whatever the outcome, so its identity reveals nothing.
    function _approvedAmount(Allowance storage a, euint64 amount) private returns (euint64) {
        euint64 periodCap = a.periodCap;
        euint64 room = FHE.sub(periodCap, FHE.min(a.spentInPeriod, periodCap));
        ebool ok = FHE.and(FHE.le(amount, a.perTxCap), FHE.le(amount, room));
        if (a.tripwire) {
            ok = FHE.and(a.armed, ok);
            a.armed = ok;
            _grantOwnerAndViewers(a, ok);
        }
        return FHE.select(ok, amount, FHE.asEuint64(0));
    }

    /// @dev Fresh per-allowance true `eq(periodCap, periodCap)`: like the accumulator seed, only holders of
    ///      `periodCap` can have the executor compute it.
    function _rearm(Allowance storage a) private {
        ebool armed = FHE.eq(a.periodCap, a.periodCap);
        a.armed = armed;
        _grantOwnerAndViewers(a, armed);
    }

    /// @dev Adds what actually moved to both accumulators and shares the receipt.
    ///      Amount-first operand order: never equal to the token's `add(balance, transferred)`.
    ///      No overflow on `spentInPeriod`: transferred <= room <= periodCap - spentInPeriod. `lifetimeSpent` wraps
    ///      only after 2^64 - 1 units (1.8e13 tokens at 6 decimals) have been paid through one allowance.
    function _recordPayment(Allowance storage a, euint64 transferred) private {
        euint64 newSpent = FHE.add(transferred, a.spentInPeriod);
        euint64 newLifetime = FHE.add(transferred, a.lifetimeSpent);
        a.spentInPeriod = newSpent;
        a.lifetimeSpent = newLifetime;
        _grantOwnerAndViewers(a, newSpent);
        _grantOwnerAndViewers(a, newLifetime);

        // Receipt: the token granted itself, the owner (from) and the merchant (to). Add the agent and the viewers.
        // Persistent grants need only this contract's transient access, which the token gave it.
        FHE.allow(transferred, a.agent);
        address[] storage viewers = a.viewers;
        for (uint256 i = 0; i < viewers.length; ++i) {
            FHE.allow(transferred, viewers[i]);
        }
    }

    function _grantOwnerAndViewers(Allowance storage a, euint64 h) private {
        FHE.allowThis(h);
        FHE.allow(h, a.owner);
        address[] storage viewers = a.viewers;
        for (uint256 i = 0; i < viewers.length; ++i) {
            FHE.allow(h, viewers[i]);
        }
    }

    function _grantOwnerAndViewers(Allowance storage a, ebool h) private {
        FHE.allowThis(h);
        FHE.allow(h, a.owner);
        address[] storage viewers = a.viewers;
        for (uint256 i = 0; i < viewers.length; ++i) {
            FHE.allow(h, viewers[i]);
        }
    }
}
