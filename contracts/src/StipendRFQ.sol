// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {Stipend} from "./Stipend.sol";
import {IERC7984Legacy} from "./interfaces/IERC7984Legacy.sol";

/// @notice The one function of the deployed cUSDCMock this contract needs beyond IERC7984Legacy:
///         selector 0x5bebed7e, confidentialTransfer(address,bytes32). Requires FHE.isAllowed(amount, msg.sender),
///         moves min-style (0 if the sender is short) and grants the returned receipt to from, to and the token.
interface IERC7984Transfer {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
}

/// @title StipendRFQ: sealed-bid requests for quotes paid through one Stipend allowance (spike, not deployed in v3)
/// @notice The owner creates a Stipend allowance whose `agent` is THIS contract, then binds it with `bindAllowance`.
///         The owner, or an operator acting for the owner's AI agent, opens a request for quotes (RFQ) to 2 or 3
///         sellers the owner approved. Each seller submits an encrypted quote made for this contract. After the
///         deadline one `settle` transaction, with no decryption at all:
///         1. computes under FHE the lowest quote p1, the second-lowest p2 and a one-hot encrypted winner flag;
///         2. calls `Stipend.pay` ONCE with merchant = this contract (escrow) and amount = max(price, 1 unit), where
///            price = p1 (first price: the product default, the only mode an operator may use unless the owner opts
///            in) or p2 (second price, advanced). Stipend's encrypted caps (and tripwire) turn an over-cap price into
///            a moved 0, so `received == 0` means "not paid" and nothing else;
///         3. forwards to EVERY seller that quoted `select(isWinner_i, received, 0)`, where `received` is the
///            receipt Stipend returned (what actually moved into escrow). The REQUESTED forwards sum to `received`;
///            with a supported token (moves exactly the requested amount or reverts) the payouts do too. A token that
///            moves less leaves a residue that only the owner can recover; the escrow never pays out more than it
///            received for this RFQ. `received > 0` proves the escrow was funded, NOT that the seller was paid: a
///            seller delivers only on its own payout > 0.
///         Publicly visible: one Stipend payment to this contract, one confidential transfer to each seller that
///         quoted, the same FHE work whoever wins. Who won and how much moved stay encrypted (except by inference:
///         with one quote the winner is public; an owner `releaseOrder` emits `OrderReleased`, a hint of a refusal).
/// @dev Persistent ACL grants (full matrix: docs/qa/sealed-rfq-hardening/ACL-MATRIX.md; tests: StipendRFQAcl.t.sol):
///      - a quote: its seller (for its own convenience) and this contract. This contract never grants a quote, p1, p2
///        or the price persistently to anyone. Stipend gets TRANSIENT access to the price (a fresh handle) for the rest of
///        the transaction.
///      - `received` (Stipend's receipt): the token (itself), the owner (token grants `from`), this contract (token
///        grants `to`; Stipend grants the agent) and Stipend's viewers CURRENT at settlement. Its VALUE is learnt
///        by more parties through inference (see the docs: the paid winner, and p2 is a losing quote). It is the
///        ranked price floored at MIN_PRICE, so a value of 1 unit does not tell a quote of 0 from a quote of 1.
///      - winner flags: this contract and the owner (who must know whom to expect delivery from). A flag is the
///        ranking result, NOT a payment: with `received == 0` nobody was paid.
///      - a seller's payout receipt: that seller, this contract and the token (token grants `to`, `from`, itself).
///      Quotes must come with a non-empty input proof: the input verifier then binds the ciphertext to
///      (this contract, the seller), so a seller cannot replay another seller's ciphertext, and no handle the
///      seller merely holds (a balance, an old receipt) can be passed off as a quote. A handle is accepted once.
contract StipendRFQ is ZamaBscConfig {
    // -----------------------------------------------------------------------------------------------------------------
    // Types and storage
    // -----------------------------------------------------------------------------------------------------------------

    uint256 public constant MIN_SELLERS = 2;
    uint256 public constant MAX_SELLERS = 3;
    /// @notice Longest time between the quote deadline and `settleBy`. Bounds how stale a settlement can be (which
    ///         Stipend period and which caps it meets) and how long a quote can stay pending.
    uint48 public constant MAX_SETTLEMENT_WINDOW = 7 days;
    /// @notice The smallest amount a settlement pays (1 base unit = 0.000001 cUSDC). A winning quote of 0 is paid
    ///         this, so `received` of 0 always means "refused". With a supported token the paid winner's payout is
    ///         then > 0 too. A paid amount of exactly MIN_PRICE stands for a ranked price of 0 or 1 (not an exact
    ///         quote). A payout of 0 always means "not paid".
    uint64 public constant MIN_PRICE = 1;

    /// @dev Numeric values are ABI and are kept from the spike (0 = SecondPrice). The product default is FirstPrice:
    ///      clients must pass it explicitly, and an operator passing 0 is refused unless the owner opted in.
    enum Pricing {
        SecondPrice, // advanced, owner opt-in for the operator: the winner is paid the second-lowest quote
        FirstPrice // default: the winner is paid its own quote
    }

    enum Status {
        None,
        Open,
        Settled,
        Cancelled
    }

    struct Request {
        Status status;
        Pricing pricing;
        uint48 deadline; // quotes accepted while block.timestamp < deadline; settle from deadline on
        uint48 settleBy; // settle only while block.timestamp < settleBy (deadline < settleBy <= deadline + window)
        uint8 quoteCount;
        uint8 minQuotes; // owner's quorum at open; settle needs max(this, the quorum at settlement) quotes
        uint64 bindingEpoch; // `bindingEpoch` at open: a later bindAllowance (even of the same id) invalidates the RFQ
        uint256 allowanceId; // the Stipend allowance bound at open; settle pays only from this one
        bytes32 specHash; // public hash of what is being bought (the order spec lives off chain)
        bytes32 orderRef; // optional idempotency key of the business order (0 = none)
        address[] sellers;
        uint64[] sellerEpochs; // index-aligned: `sellerEpoch[seller]` at open; a revoke bumps it for good
        euint64[] quotes; // index-aligned with sellers; zero handle = no quote
        euint64 received; // Stipend's receipt: what moved into escrow (set by settle)
        ebool[] isWinner; // index-aligned with sellers; zero handle for a seller that did not quote
        euint64[] payouts; // token receipts of the forwards, index-aligned; zero handle for no quote
    }

    Stipend public immutable stipend;
    IERC7984Legacy public immutable token;
    address public immutable owner;
    address public operator;
    /// @notice The Stipend allowance new RFQs are bound to. Its owner must be `owner` and its agent this contract.
    ///         An RFQ keeps the allowance (and `bindingEpoch`) it was opened with; it never follows a later binding.
    uint256 public allowanceId;
    /// @notice Incremented by every `bindAllowance`, including a re-bind of the same id. An RFQ opened under an
    ///         older epoch can no longer settle: it must be cancelled and quoted again (A -> B -> A included).
    uint64 public bindingEpoch;

    mapping(address seller => bool) public approvedSeller;
    /// @notice Incremented every time a seller's approval changes (approve or revoke; a no-op call changes nothing).
    ///         An RFQ records it at open; the seller may quote and be paid in that RFQ only while it is still
    ///         approved AND its epoch is unchanged, so a revoke is final for every RFQ opened before it, even if the
    ///         seller is approved again later. O(1) per change: no loop over RFQs.
    mapping(address seller => uint64) public sellerEpoch;

    /// @notice Owner policy: quotes needed to settle (default 2; 1 enables single-seller fallback). Only the owner
    ///         changes it; an RFQ needs the larger of the quorum at its opening and at its settlement.
    uint8 public minQuotes = 2;
    /// @notice Owner policy: whether the operator may open second-price RFQs (default false). The owner always may.
    bool public operatorMaySecondPrice;
    /// @notice Business-order idempotency: the RFQ currently holding an order reference (0 = free). A reference is
    ///         freed when its RFQ is cancelled, or by the owner (`releaseOrder(ref, rfqId)`, naming the holder) after
    ///         a settlement the owner decrypted as refused.
    mapping(bytes32 orderRef => uint256 rfqId) public rfqOfOrder;
    mapping(uint256 rfqId => Request) private _requests;
    /// @dev Every quote handle ever accepted (M-03). The input proof binds a ciphertext to (this contract, seller)
    ///      but not to an RFQ, so without this a seller could submit the same handle in several RFQs (or again in
    ///      the same one) and make its quotes publicly linkable by handle equality.
    mapping(bytes32 handle => bool) private _quoteHandleUsed;
    uint256 public nextRfqId = 1;

    bytes32 private constant _LOCK_SLOT = keccak256("stipend.rfq.reentrancy.lock");

    // -----------------------------------------------------------------------------------------------------------------
    // Events and errors
    // -----------------------------------------------------------------------------------------------------------------

    event OperatorSet(address indexed operator);
    event AllowanceBound(uint256 indexed allowanceId, uint64 bindingEpoch);
    event SellerApproved(address indexed seller, bool approved, uint64 sellerEpoch);
    event RfqOpened(
        uint256 indexed rfqId,
        uint256 indexed allowanceId,
        bytes32 indexed orderRef,
        Pricing pricing,
        uint48 deadline,
        uint48 settleBy,
        bytes32 specHash,
        address[] sellers
    );
    event QuoteSubmitted(uint256 indexed rfqId, address indexed seller, bool replaced);
    event RfqCancelled(uint256 indexed rfqId);
    event PolicySet(uint8 minQuotes, bool operatorMaySecondPrice);
    event OrderReleased(bytes32 indexed orderRef, uint256 indexed rfqId);
    /// @notice The owner moved the escrow's whole balance (unsolicited deposits only: see `recoverStrayBalance`) to
    ///         itself. `received` is the token's receipt (encrypted).
    event StrayBalanceRecovered(euint64 received);
    /// @notice `received` is the encrypted amount that moved from the owner into escrow (0 if a cap refused it).
    event RfqSettled(uint256 indexed rfqId, uint8 quoteCount, euint64 received);

    error NotOwner(address caller);
    error NotOwnerOrOperator(address caller);
    error ZeroAddress();
    error InvalidOperator(address operator);
    error AllowanceMismatch(uint256 allowanceId);
    error AllowanceNotBound();
    /// @notice The allowance is revoked, paused or expired (or expires before `settleBy`), or its merchant allowlist
    ///         is on without this contract on it.
    error AllowanceNotUsable(uint256 allowanceId);
    /// @notice `bindAllowance` ran after this RFQ was opened: it must be cancelled and quoted again.
    error AllowanceRebound(uint256 rfqId);
    error InvalidSettleBy(uint48 settleBy);
    error SettlementExpired(uint256 rfqId, uint48 settleBy);
    /// @notice The seller was revoked (possibly re-approved since) after the RFQ was opened. The RFQ must be
    ///         cancelled and quoted again without it. (The check also refuses a seller equal to the owner or the
    ///         current operator; `setSellers`/`setOperator` already make that impossible: defence in depth.)
    error SellerNotAuthorized(uint256 rfqId, address seller);
    /// @notice `who` (the operator or an invited seller, quoting or not) is a CURRENT Stipend viewer of the allowance:
    ///         it would be granted every new receipt and cap. Recoverable: remove the viewer, then rotate the caps (`updateCaps`), because
    ///         ACL grants are permanent and a removed viewer keeps the caps it was given. Stipend's viewer history is
    ///         not readable on chain, so a FORMER viewer is not detected here (owner's responsibility, documented).
    error RoleOverlap(address who);
    error InvalidSellerCount(uint256 count);
    error SellerNotApproved(address seller);
    error InvalidSeller(address seller);
    error DuplicateSeller(address seller);
    error InvalidDeadline(uint48 deadline);
    error UnknownRfq(uint256 rfqId);
    error NotOpen(uint256 rfqId);
    error DeadlinePassed(uint256 rfqId, uint48 deadline);
    error DeadlineNotReached(uint256 rfqId, uint48 deadline);
    error NotASeller(uint256 rfqId, address caller);
    error EmptyProof();
    /// @notice This quote handle was already submitted (to this or another RFQ). Encrypt the quote again: every
    ///         encryption yields a new handle, so a genuine update is never refused.
    error QuoteHandleReused(bytes32 handle);
    error NoQuotes(uint256 rfqId);
    error Reentrancy();
    error InvalidPolicy(uint8 minQuotes);
    error PricingNotAllowed(Pricing pricing);
    error QuorumUnreachable(uint256 sellers, uint8 minQuotes);
    error QuorumNotMet(uint256 rfqId, uint256 quoteCount, uint256 required);
    error DuplicateOrder(bytes32 orderRef, uint256 rfqId);
    error OrderNotHeld(bytes32 orderRef);
    /// @notice `releaseOrder` named another RFQ than the one holding the reference now (a stale or mistaken release).
    error StaleOrderRelease(bytes32 orderRef, uint256 heldBy, uint256 expectedRfqId);
    error NothingToRecover();
    error NotSettled(uint256 rfqId);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        _;
    }

    modifier onlyOwnerOrOperator() {
        if (msg.sender != owner && msg.sender != operator) revert NotOwnerOrOperator(msg.sender);
        _;
    }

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

    /// @param stipend_ The deployed Stipend (v3 on chain 97: 0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA).
    /// @param operator_ Address allowed to open, settle and cancel RFQs for the owner (an AI agent's key); may be 0.
    /// @dev `owner = msg.sender`, like Stipend's allowances.
    constructor(Stipend stipend_, address operator_) {
        if (address(stipend_) == address(0)) revert ZeroAddress();
        stipend = stipend_;
        token = stipend_.token();
        owner = msg.sender;
        _checkOperator(operator_);
        operator = operator_;
        emit OperatorSet(operator_);
        emit PolicySet(minQuotes, operatorMaySecondPrice);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Owner
    // -----------------------------------------------------------------------------------------------------------------

    /// @notice Rotate the operator (0 = none). The operator can never be the owner or an approved seller, so the
    ///         AI agent's key is never paid by, nor granted anything by, the RFQs it runs. A revoked seller that
    ///         becomes operator stays unable to quote or be paid in the RFQs it was invited to (its epoch moved).
    function setOperator(address operator_) external onlyOwner {
        _checkOperator(operator_);
        operator = operator_;
        emit OperatorSet(operator_);
    }

    /// @notice Use Stipend allowance `id` for RFQs opened from now on. It must belong to `owner`, name this contract
    ///         as its agent, and be usable (not revoked, not expired). Every RFQ still open under the previous
    ///         binding is invalidated (it can only be cancelled), so re-binding is also an O(1) "cancel all".
    function bindAllowance(uint256 id) external onlyOwner {
        Stipend.AllowanceInfo memory info = stipend.getAllowance(id);
        if (info.owner != owner || info.agent != address(this)) revert AllowanceMismatch(id);
        if (info.revoked || block.timestamp >= info.expiry) revert AllowanceNotUsable(id);
        allowanceId = id;
        uint64 epoch = ++bindingEpoch;
        emit AllowanceBound(id, epoch);
    }

    /// @notice The owner's registry of sellers that may be invited. Against lowball bots and sybil sellers: only
    ///         accountable sellers the owner vetted can win (see docs/sealed-rfq-spike.md, "Sabotage").
    ///         Revoking takes effect in every RFQ already open: the seller can no longer quote, and an RFQ in which
    ///         it quoted can no longer settle (cancel and quote again: its quote is never silently dropped, because
    ///         that would change the winner or the second price). Re-approving does not revive old RFQs.
    function setSellers(address[] calldata sellers, bool approved) external onlyOwner {
        for (uint256 i = 0; i < sellers.length; ++i) {
            address s = sellers[i];
            if (s == address(0)) revert ZeroAddress();
            if (s == address(this) || s == address(stipend) || s == address(token)) revert InvalidSeller(s);
            // The owner and the operator are never approved (they could otherwise be paid by an RFQ they run).
            if (approved && (s == owner || s == operator)) revert InvalidSeller(s);
            if (approvedSeller[s] == approved) continue; // no change, no epoch bump
            approvedSeller[s] = approved;
            uint64 epoch = ++sellerEpoch[s];
            emit SellerApproved(s, approved, epoch);
        }
    }

    /// @notice Set the owner's policy. `minQuotes_` in 1..MAX_SELLERS; 1 allows a single-seller settlement (the sole
    ///         seller is paid its own quote, and everyone sees who it was). The operator cannot change it.
    function setPolicy(uint8 minQuotes_, bool operatorMaySecondPrice_) external onlyOwner {
        if (minQuotes_ == 0 || minQuotes_ > MAX_SELLERS) revert InvalidPolicy(minQuotes_);
        minQuotes = minQuotes_;
        operatorMaySecondPrice = operatorMaySecondPrice_;
        emit PolicySet(minQuotes_, operatorMaySecondPrice_);
    }

    /// @notice Free an order reference held by a SETTLED RFQ, so the same business order can be quoted again (an open
    ///         RFQ frees its reference with `cancel`). Owner only: it is the one who can decrypt `received`.
    ///         `expectedRfqId` must be the RFQ that holds the reference NOW (finding R2-M03): a stale release, decided
    ///         for an older RFQ of the same order, can never free the reference of a newer RFQ (after a release and a
    ///         re-quote), and a second release of the same decision reverts (`OrderNotHeld`).
    ///         The contract does NOT verify that the settlement was refused: the payment amount is encrypted and no
    ///         plaintext outcome is published. The owner must first decrypt `received` for `expectedRfqId` (0 means
    ///         refused) and release only then. Releasing a paid order re-opens it to a second purchase: that is the
    ///         owner's decision. `orderRef` guards an honest client against ACCIDENTAL duplicates; it does not bind a
    ///         compromised operator, which can always pick another reference (or 0). Against that, the bounds are
    ///         Stipend's caps, payment limit and tripwire.
    function releaseOrder(bytes32 orderRef, uint256 expectedRfqId) external onlyOwner {
        uint256 rfqId = rfqOfOrder[orderRef];
        if (rfqId == 0) revert OrderNotHeld(orderRef);
        if (rfqId != expectedRfqId) revert StaleOrderRelease(orderRef, rfqId, expectedRfqId);
        Request storage r = _requests[rfqId];
        // Defence in depth: the holder always records this reference (set together in openRfq).
        if (r.orderRef != orderRef) revert StaleOrderRelease(orderRef, rfqId, expectedRfqId);
        if (r.status != Status.Settled) revert NotSettled(rfqId);
        delete rfqOfOrder[orderRef];
        emit OrderReleased(orderRef, rfqId);
    }

    /// @notice L-04: move the escrow's whole confidential balance to the owner. Settlement is atomic (pay in, forward
    ///         out in one transaction, payouts summing to `received`), so between transactions the escrow holds only
    ///         unsolicited deposits (a direct transfer by mistake, or what a token that under-forwards left behind).
    ///         The recipient is fixed to the owner: no arbitrary withdrawal, and nothing owed to a pending RFQ is ever
    ///         in escrow. The owner returns a stranger's deposit off chain if it wants to. Leftovers of an
    ///         under-forwarding token were owed to a winner that saw a payout of 0 and, by the delivery rule, did not
    ///         deliver; they came from the owner. After the escrow's first settlement its balance handle exists, so a
    ///         call with nothing stray moves an encrypted 0 (`NothingToRecover` only before any activity).
    function recoverStrayBalance() external onlyOwner nonReentrant returns (euint64 recovered) {
        euint64 bal = token.confidentialBalanceOf(address(this));
        if (!FHE.isInitialized(bal)) revert NothingToRecover();
        FHE.allowTransient(bal, address(token));
        recovered = IERC7984Transfer(address(token)).confidentialTransfer(owner, bal);
        emit StrayBalanceRecovered(recovered);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // RFQ lifecycle
    // -----------------------------------------------------------------------------------------------------------------

    /// @notice Open an RFQ to 2 or 3 approved sellers, bound to the current allowance. Everything here is public.
    /// @param deadline Quotes are accepted while `block.timestamp < deadline`.
    /// @param settleBy Settlement is possible while `deadline <= block.timestamp < settleBy`; afterwards the RFQ can
    ///        only be cancelled. `deadline < settleBy <= deadline + MAX_SETTLEMENT_WINDOW` and `settleBy` must not
    ///        be after the allowance's expiry.
    /// @param pricing FirstPrice is the default. The operator may use SecondPrice only if `operatorMaySecondPrice`.
    /// @param orderRef Idempotency key of the business order, e.g. keccak256 of the client's order id (0 = none, for
    ///        intentional repeat purchases without a key). Refused while another RFQ that is open or settled holds it.
    function openRfq(
        address[] calldata sellers,
        uint48 deadline,
        uint48 settleBy,
        Pricing pricing,
        bytes32 specHash,
        bytes32 orderRef
    ) external onlyOwnerOrOperator returns (uint256 rfqId) {
        if (pricing == Pricing.SecondPrice && msg.sender != owner && !operatorMaySecondPrice) {
            revert PricingNotAllowed(pricing);
        }
        if (sellers.length < minQuotes) revert QuorumUnreachable(sellers.length, minQuotes);
        (uint256 id, uint64[] memory epochs) = _validateOpen(sellers, deadline, settleBy);
        rfqId = nextRfqId++;
        _claimOrder(orderRef, rfqId);
        Request storage r = _requests[rfqId];
        r.status = Status.Open;
        r.pricing = pricing;
        r.deadline = deadline;
        r.settleBy = settleBy;
        r.bindingEpoch = bindingEpoch;
        r.allowanceId = id;
        r.specHash = specHash;
        r.orderRef = orderRef;
        r.minQuotes = minQuotes;
        r.sellers = sellers;
        r.sellerEpochs = epochs;
        r.quotes = new euint64[](sellers.length);
        _emitOpened(rfqId, r);
    }

    /// @notice Submit (or replace, before the deadline) an encrypted quote. Encrypt it for THIS contract with the
    ///         seller's own address as the user; the proof must not be empty and the handle must be new. A
    ///         replacement does not change `quoteCount` (public: `QuoteSubmitted.replaced`).
    /// @dev Proof semantics (@fhevm/solidity 0.14.9, FHEVMExecutor.verifyInput -> InputVerifier): the coprocessors'
    ///      signature covers the handles, the user (msg.sender here: the seller), the contract (this one) and the
    ///      chain id. It does NOT cover an RFQ id or the spec hash, hence the handle-reuse check above.
    function submitQuote(uint256 rfqId, externalEuint64 encQuote, bytes calldata inputProof) external {
        Request storage r = _open(rfqId);
        if (block.timestamp >= r.deadline) revert DeadlinePassed(rfqId, r.deadline);
        if (r.bindingEpoch != bindingEpoch) revert AllowanceRebound(rfqId); // can never settle: refuse early
        uint256 i = _sellerIndex(r, rfqId, msg.sender);
        _checkSeller(r, rfqId, i);
        if (inputProof.length == 0) revert EmptyProof();
        euint64 q = FHE.fromExternal(encQuote, inputProof);
        bytes32 h = euint64.unwrap(q);
        if (_quoteHandleUsed[h]) revert QuoteHandleReused(h);
        _quoteHandleUsed[h] = true;
        FHE.allowThis(q);
        FHE.allow(q, msg.sender);
        bool replaced = FHE.isInitialized(r.quotes[i]);
        if (!replaced) ++r.quoteCount;
        r.quotes[i] = q;
        emit QuoteSubmitted(rfqId, msg.sender, replaced);
    }

    /// @notice Cancel an open RFQ. Nothing has moved; quotes stay encrypted forever.
    function cancel(uint256 rfqId) external onlyOwnerOrOperator {
        Request storage r = _open(rfqId);
        r.status = Status.Cancelled;
        bytes32 ref = r.orderRef;
        if (ref != bytes32(0) && rfqOfOrder[ref] == rfqId) delete rfqOfOrder[ref]; // the order may be quoted again
        emit RfqCancelled(rfqId);
    }

    /// @notice Settle after the deadline: pick the winner under FHE, pay once through Stipend into escrow, forward
    ///         to every seller that quoted `isWinner ? received : 0`. Reverts (and the RFQ stays open) if Stipend
    ///         refuses publicly (paused, revoked, expired, payment limit reached, operator missing), if the RFQ's
    ///         allowance binding was replaced, if `settleBy` has passed, or if a seller that quoted is no longer
    ///         authorized (revoked), or if the operator or any invited seller (quoting or silent) is a current
    ///         Stipend viewer. A
    ///         replaced binding, an expired `settleBy` and a revoked seller are final (cancel and quote again); a
    ///         viewer overlap is recoverable (`removeViewer`). Reverts `PricingNotAllowed` when the operator settles
    ///         a second-price RFQ (whoever opened it) while `operatorMaySecondPrice` is off: the owner settles it.
    ///         Stipend's caps, tripwire and period are those in force
    ///         AT SETTLEMENT: the RFQ reserves no budget at open, and a settlement after a period rollover is charged
    ///         to the new period.
    /// @dev No branch depends on an encrypted value. The only public branches are on the number of quotes and the
    ///      pricing mode, both public. With a single quote (only if the owner set `minQuotes = 1`) there is no second
    ///      price: the sole seller is paid its own quote, and everyone knows it was alone (`quoteCount` is public).
    function settle(uint256 rfqId) external onlyOwnerOrOperator nonReentrant returns (euint64 received) {
        Request storage r = _open(rfqId);
        (uint256[] memory idx, euint64[] memory q) = _validateSettle(r, rfqId);
        r.status = Status.Settled; // before any external call that moves value

        (ebool[] memory win, euint64 price) = _rank(q, r.pricing);
        // Zero-price policy: pay at least MIN_PRICE. One scalar max, no branch on the encrypted price. It also makes
        // `price` a fresh handle for k = 1 (L-01).
        price = FHE.max(price, MIN_PRICE);

        // One Stipend payment into escrow, then forward.
        received = _payEscrow(r.allowanceId, price, invoiceIdOf(rfqId));
        r.received = received;

        _forward(r, idx, win, received);
        emit RfqSettled(rfqId, uint8(idx.length), received);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Views
    // -----------------------------------------------------------------------------------------------------------------

    function getRfq(uint256 rfqId)
        external
        view
        returns (
            Status status,
            Pricing pricing,
            uint48 deadline,
            uint8 quoteCount,
            bytes32 specHash,
            address[] memory sellers
        )
    {
        Request storage r = _existing(rfqId);
        return (r.status, r.pricing, r.deadline, r.quoteCount, r.specHash, r.sellers);
    }

    /// @notice Policy and idempotency data of an RFQ: the quorum recorded at open and the order reference.
    function getRfqPolicy(uint256 rfqId) external view returns (uint8 minQuotesAtOpen, bytes32 orderRef) {
        Request storage r = _existing(rfqId);
        return (r.minQuotes, r.orderRef);
    }

    /// @notice What an RFQ is bound to: the allowance and binding epoch at open, `settleBy`, and each seller's
    ///         approval epoch at open.
    function getRfqBinding(uint256 rfqId)
        external
        view
        returns (uint256 boundAllowanceId, uint64 boundEpoch, uint48 settleBy, uint64[] memory sellerEpochs)
    {
        Request storage r = _existing(rfqId);
        return (r.allowanceId, r.bindingEpoch, r.settleBy, r.sellerEpochs);
    }

    /// @notice Whether seller `i` of an RFQ may still quote and be paid in it (approved, same approval epoch as at
    ///         open, and neither the owner nor the current operator). Viewer overlap is checked at settle.
    function isSellerAuthorized(uint256 rfqId, uint256 i) external view returns (bool) {
        Request storage r = _existing(rfqId);
        return i < r.sellers.length && _sellerAuthorized(r, i);
    }

    /// @notice Encrypted handles of an RFQ. Quotes: decryptable only by their own seller (context: this contract).
    ///         `received`: the owner, with the TOKEN as the context. Winner flags: the owner, with THIS contract as
    ///         the context. Payouts: each seller its own, with the TOKEN as the context.
    function getEncryptedRfq(uint256 rfqId)
        external
        view
        returns (euint64[] memory quotes, euint64 received, ebool[] memory isWinner, euint64[] memory payouts)
    {
        Request storage r = _existing(rfqId);
        return (r.quotes, r.received, r.isWinner, r.payouts);
    }

    /// @notice The Stipend invoice id `settle` uses for an RFQ (merchant = this contract).
    function invoiceIdOf(uint256 rfqId) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), rfqId));
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Internals
    // -----------------------------------------------------------------------------------------------------------------

    function _existing(uint256 rfqId) private view returns (Request storage r) {
        r = _requests[rfqId];
        if (r.status == Status.None) revert UnknownRfq(rfqId);
    }

    function _open(uint256 rfqId) private view returns (Request storage r) {
        r = _existing(rfqId);
        if (r.status != Status.Open) revert NotOpen(rfqId);
    }

    /// @dev Every public check of `settle`; returns the sellers that quoted (public) and their quotes.
    function _validateSettle(Request storage r, uint256 rfqId)
        private
        view
        returns (uint256[] memory idx, euint64[] memory q)
    {
        if (block.timestamp < r.deadline) revert DeadlineNotReached(rfqId, r.deadline);
        if (block.timestamp >= r.settleBy) revert SettlementExpired(rfqId, r.settleBy);
        uint256 k = r.quoteCount;
        if (k == 0) revert NoQuotes(rfqId);
        uint256 required = r.minQuotes > minQuotes ? r.minQuotes : minQuotes;
        if (k < required) revert QuorumNotMet(rfqId, k, required);
        if (r.bindingEpoch != bindingEpoch) revert AllowanceRebound(rfqId);
        // Like the quorum, the pricing permission applies at settlement too: an owner who withdraws the operator's
        // second-price permission also stops the second-price RFQs the operator opened before (cancel them).
        if (r.pricing == Pricing.SecondPrice && msg.sender != owner && !operatorMaySecondPrice) {
            revert PricingNotAllowed(r.pricing);
        }

        (idx, q) = _quoted(r, k);
        for (uint256 j = 0; j < k; ++j) {
            _checkSeller(r, rfqId, idx[j]);
        }
        // Viewer overlap (R2-L01): the operator and EVERY invited seller, quoting or silent, like at open. Stipend
        // grants the new receipt (`received`, the paid price) to its current viewers, so a silent seller made a
        // viewer after open would learn it too. Only the owner adds viewers: a seller cannot cause this refusal.
        address[] memory viewers = stipend.getViewers(r.allowanceId);
        _checkNotViewer(operator, viewers);
        uint256 n = r.sellers.length;
        for (uint256 i = 0; i < n; ++i) {
            _checkNotViewer(r.sellers[i], viewers);
        }
    }

    function _claimOrder(bytes32 orderRef, uint256 rfqId) private {
        if (orderRef == bytes32(0)) return;
        uint256 holder = rfqOfOrder[orderRef];
        // A holder is always Open or Settled: cancel and releaseOrder free the reference.
        if (holder != 0) revert DuplicateOrder(orderRef, holder);
        rfqOfOrder[orderRef] = rfqId;
    }

    function _emitOpened(uint256 rfqId, Request storage r) private {
        emit RfqOpened(rfqId, r.allowanceId, r.orderRef, r.pricing, r.deadline, r.settleBy, r.specHash, r.sellers);
    }

    /// @dev Every public check of `openRfq`; returns the bound allowance and each seller's approval epoch.
    function _validateOpen(address[] calldata sellers, uint48 deadline, uint48 settleBy)
        private
        view
        returns (uint256 id, uint64[] memory epochs)
    {
        uint256 n = sellers.length;
        if (n < MIN_SELLERS || n > MAX_SELLERS) revert InvalidSellerCount(n);
        if (deadline <= block.timestamp) revert InvalidDeadline(deadline);
        if (settleBy <= deadline || settleBy - deadline > MAX_SETTLEMENT_WINDOW) revert InvalidSettleBy(settleBy);
        id = allowanceId;
        if (id == 0) revert AllowanceNotBound();
        Stipend.AllowanceInfo memory info = stipend.getAllowance(id);
        if (info.revoked || info.paused || settleBy > info.expiry) revert AllowanceNotUsable(id);
        // With Stipend's merchant allowlist on, this contract (the escrow merchant) must be on it, else every settle
        // reverts. The owner can still change the allowlist later; settle then reverts publicly (MerchantNotAllowed).
        if (info.allowlistEnabled && !stipend.isMerchantAllowed(id, address(this))) revert AllowanceNotUsable(id);
        address[] memory viewers = stipend.getViewers(id);
        _checkNotViewer(operator, viewers);

        epochs = new uint64[](n);
        for (uint256 i = 0; i < n; ++i) {
            address s = sellers[i];
            // The owner and the operator never quote: a payout would give the operator (the AI agent) a signal.
            if (s == owner || s == operator) revert InvalidSeller(s);
            if (!approvedSeller[s]) revert SellerNotApproved(s);
            for (uint256 j = 0; j < i; ++j) {
                if (sellers[j] == s) revert DuplicateSeller(s);
            }
            _checkNotViewer(s, viewers);
            epochs[i] = sellerEpoch[s];
        }
    }

    function _checkOperator(address operator_) private view {
        if (operator_ == address(0)) return;
        if (
            operator_ == owner || operator_ == address(this) || operator_ == address(stipend)
                || operator_ == address(token) || approvedSeller[operator_]
        ) revert InvalidOperator(operator_);
    }

    function _sellerAuthorized(Request storage r, uint256 i) private view returns (bool) {
        address s = r.sellers[i];
        return approvedSeller[s] && sellerEpoch[s] == r.sellerEpochs[i] && s != owner && s != operator;
    }

    function _checkSeller(Request storage r, uint256 rfqId, uint256 i) private view {
        if (!_sellerAuthorized(r, i)) revert SellerNotAuthorized(rfqId, r.sellers[i]);
    }

    /// @dev Stipend grants every receipt (and the caps) to the allowance's viewers. A viewer that is also the
    ///      operator or a seller would see what its role must not. At most 3 viewers (Stipend.MAX_VIEWERS).
    function _checkNotViewer(address who, address[] memory viewers) private pure {
        if (who == address(0)) return;
        for (uint256 v = 0; v < viewers.length; ++v) {
            if (viewers[v] == who) revert RoleOverlap(who);
        }
    }

    function _sellerIndex(Request storage r, uint256 rfqId, address who) private view returns (uint256) {
        uint256 n = r.sellers.length;
        for (uint256 i = 0; i < n; ++i) {
            if (r.sellers[i] == who) return i;
        }
        revert NotASeller(rfqId, who);
    }

    /// @dev Stipend imports `price` with an EMPTY proof: it accepts a handle the caller (this contract) is allowed on,
    ///      once this contract grants Stipend transient access to it. Stipend's `_requireNotHeld` passes because
    ///      Stipend never holds a ranking result persistently. `price` is always fresh: `max(p, MIN_PRICE)` of the
    ///      ranking result. (Before the zero-price floor, for k = 1 it was the sole seller's stored quote handle,
    ///      held by Stipend transiently only: finding L-01.) The token only ever sees Stipend's `approved`.
    function _payEscrow(uint256 id, euint64 price, bytes32 invoiceId) private returns (euint64) {
        FHE.allowTransient(price, address(stipend));
        return stipend.pay(id, address(this), FHE.toExternal(price), "", invoiceId);
    }

    /// @dev The sellers that quoted (public), in seller order: ties go to the lower index.
    function _quoted(Request storage r, uint256 k) private view returns (uint256[] memory idx, euint64[] memory q) {
        idx = new uint256[](k);
        q = new euint64[](k);
        uint256 n = r.sellers.length;
        uint256 m;
        for (uint256 i = 0; i < n; ++i) {
            if (FHE.isInitialized(r.quotes[i])) {
                idx[m] = i;
                q[m] = r.quotes[i];
                ++m;
            }
        }
    }

    /// @dev Forward exactly what was received to the winner and an encrypted 0 to every other seller that quoted.
    ///      One-hot flags make the requested forwards sum to `received`, so the escrow never pays out more than it
    ///      received (a supported token moves exactly that; a faulty one can move less, leaving a residue).
    function _forward(Request storage r, uint256[] memory idx, ebool[] memory win, euint64 received) private {
        uint256 n = r.sellers.length;
        r.isWinner = new ebool[](n);
        r.payouts = new euint64[](n);
        euint64 zero = FHE.asEuint64(0);
        for (uint256 j = 0; j < idx.length; ++j) {
            uint256 i = idx[j];
            FHE.allowThis(win[j]);
            FHE.allow(win[j], owner);
            r.isWinner[i] = win[j];
            euint64 out = FHE.select(win[j], received, zero);
            FHE.allowTransient(out, address(token));
            r.payouts[i] = IERC7984Transfer(address(token)).confidentialTransfer(r.sellers[i], out);
        }
    }

    /// @dev One-hot winner flags (lowest quote, ties to the lower index) and the price, for k = 1, 2 or 3 quotes.
    ///      k = 3: w0 = q0<=q1 & q0<=q2, w1 = q1<q0 & q1<=q2, w2 = q2<q0 & q2<q1 (exactly one is true for any
    ///      values); p1 = min(min(q0,q1),q2); p2 = max(min(q0,q1), min(max(q0,q1),q2)).
    function _rank(euint64[] memory q, Pricing pricing) private returns (ebool[] memory w, euint64 price) {
        uint256 k = q.length;
        w = new ebool[](k);
        if (k == 1) {
            w[0] = FHE.asEbool(true);
            return (w, q[0]);
        }
        if (k == 2) {
            ebool le01 = FHE.le(q[0], q[1]);
            w[0] = le01;
            w[1] = FHE.not(le01);
            price = pricing == Pricing.SecondPrice ? FHE.max(q[0], q[1]) : FHE.min(q[0], q[1]);
            return (w, price);
        }
        ebool le01_ = FHE.le(q[0], q[1]);
        ebool le02 = FHE.le(q[0], q[2]);
        ebool le12 = FHE.le(q[1], q[2]);
        w[0] = FHE.and(le01_, le02);
        w[1] = FHE.and(FHE.not(le01_), le12);
        w[2] = FHE.not(FHE.or(le02, le12));
        euint64 lo01 = FHE.min(q[0], q[1]);
        if (pricing == Pricing.SecondPrice) {
            price = FHE.max(lo01, FHE.min(FHE.max(q[0], q[1]), q[2]));
        } else {
            price = FHE.min(lo01, q[2]);
        }
    }
}
