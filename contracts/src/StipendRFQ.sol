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
///         2. calls `Stipend.pay` ONCE with merchant = this contract (escrow) and amount = p2 (second price, default)
///            or p1 (first price). Stipend's encrypted caps (and tripwire) turn an over-cap price into a moved 0;
///         3. forwards to EVERY seller that quoted `select(isWinner_i, received, 0)`, where `received` is the
///            receipt Stipend returned (what actually moved into escrow). The payouts sum to `received`, so the
///            escrow never pays out more than it received for this RFQ.
///         Publicly visible: one Stipend payment to this contract, one confidential transfer to each seller that
///         quoted, the same FHE work whoever wins. Who won and how much moved stay encrypted.
/// @dev Who can decrypt what (see docs/sealed-rfq-spike.md for the full inference table):
///      - a quote: only its seller (granted for its own convenience) and this contract. This contract never grants
///        a quote, p1, p2 or the price to anyone. The owner and the operator are never granted a quote.
///      - `received` (Stipend's receipt): the owner (token grants `from`), this contract (token grants `to`; Stipend
///        grants the agent) and Stipend's viewers.
///      - winner flags: this contract and the owner (who must know whom to expect delivery from).
///      - a seller's payout receipt: that seller and this contract (token grants `from` and `to`).
///      Quotes must come with a non-empty input proof: the input verifier then binds the ciphertext to
///      (this contract, the seller), so a seller cannot replay another seller's ciphertext, and no handle the
///      seller merely holds (a balance, an old receipt) can be passed off as a quote.
contract StipendRFQ is ZamaBscConfig {
    // -----------------------------------------------------------------------------------------------------------------
    // Types and storage
    // -----------------------------------------------------------------------------------------------------------------

    uint256 public constant MIN_SELLERS = 2;
    uint256 public constant MAX_SELLERS = 3;

    enum Pricing {
        SecondPrice, // Vickrey: the winner is paid the second-lowest quote
        FirstPrice // the winner is paid its own quote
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
        uint8 quoteCount;
        bytes32 specHash; // public hash of what is being bought (the order spec lives off chain)
        address[] sellers;
        euint64[] quotes; // index-aligned with sellers; zero handle = no quote
        euint64 received; // Stipend's receipt: what moved into escrow (set by settle)
        ebool[] isWinner; // index-aligned with sellers; zero handle for a seller that did not quote
        euint64[] payouts; // token receipts of the forwards, index-aligned; zero handle for no quote
    }

    Stipend public immutable stipend;
    IERC7984Legacy public immutable token;
    address public immutable owner;
    address public operator;
    /// @notice The Stipend allowance this contract pays from. Its owner must be `owner` and its agent this contract.
    uint256 public allowanceId;

    mapping(address seller => bool) public approvedSeller;
    mapping(uint256 rfqId => Request) private _requests;
    uint256 public nextRfqId = 1;

    bytes32 private constant _LOCK_SLOT = keccak256("stipend.rfq.reentrancy.lock");

    // -----------------------------------------------------------------------------------------------------------------
    // Events and errors
    // -----------------------------------------------------------------------------------------------------------------

    event OperatorSet(address indexed operator);
    event AllowanceBound(uint256 indexed allowanceId);
    event SellerApproved(address indexed seller, bool approved);
    event RfqOpened(uint256 indexed rfqId, Pricing pricing, uint48 deadline, bytes32 specHash, address[] sellers);
    event QuoteSubmitted(uint256 indexed rfqId, address indexed seller, bool replaced);
    event RfqCancelled(uint256 indexed rfqId);
    /// @notice `received` is the encrypted amount that moved from the owner into escrow (0 if a cap refused it).
    event RfqSettled(uint256 indexed rfqId, uint8 quoteCount, euint64 received);

    error NotOwner(address caller);
    error NotOwnerOrOperator(address caller);
    error ZeroAddress();
    error AllowanceMismatch(uint256 allowanceId);
    error AllowanceNotBound();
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
    error NoQuotes(uint256 rfqId);
    error Reentrancy();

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
        operator = operator_;
        emit OperatorSet(operator_);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Owner
    // -----------------------------------------------------------------------------------------------------------------

    function setOperator(address operator_) external onlyOwner {
        operator = operator_;
        emit OperatorSet(operator_);
    }

    /// @notice Use Stipend allowance `id`. It must belong to `owner` and name this contract as its agent.
    function bindAllowance(uint256 id) external onlyOwner {
        Stipend.AllowanceInfo memory info = stipend.getAllowance(id);
        if (info.owner != owner || info.agent != address(this)) revert AllowanceMismatch(id);
        allowanceId = id;
        emit AllowanceBound(id);
    }

    /// @notice The owner's registry of sellers that may be invited. Against lowball bots and sybil sellers: only
    ///         accountable sellers the owner vetted can win (see docs/sealed-rfq-spike.md, "Sabotage").
    function setSellers(address[] calldata sellers, bool approved) external onlyOwner {
        for (uint256 i = 0; i < sellers.length; ++i) {
            address s = sellers[i];
            if (s == address(0)) revert ZeroAddress();
            if (s == address(this) || s == address(stipend) || s == address(token)) revert InvalidSeller(s);
            approvedSeller[s] = approved;
            emit SellerApproved(s, approved);
        }
    }

    // -----------------------------------------------------------------------------------------------------------------
    // RFQ lifecycle
    // -----------------------------------------------------------------------------------------------------------------

    /// @notice Open an RFQ to 2 or 3 approved sellers. Everything here is public.
    function openRfq(address[] calldata sellers, uint48 deadline, Pricing pricing, bytes32 specHash)
        external
        onlyOwnerOrOperator
        returns (uint256 rfqId)
    {
        uint256 n = sellers.length;
        if (n < MIN_SELLERS || n > MAX_SELLERS) revert InvalidSellerCount(n);
        if (deadline <= block.timestamp) revert InvalidDeadline(deadline);
        for (uint256 i = 0; i < n; ++i) {
            // The owner and the operator never quote: a payout would give the operator (the AI agent) a signal.
            if (sellers[i] == owner || sellers[i] == operator) revert InvalidSeller(sellers[i]);
            if (!approvedSeller[sellers[i]]) revert SellerNotApproved(sellers[i]);
            for (uint256 j = 0; j < i; ++j) {
                if (sellers[j] == sellers[i]) revert DuplicateSeller(sellers[i]);
            }
        }
        rfqId = nextRfqId++;
        Request storage r = _requests[rfqId];
        r.status = Status.Open;
        r.pricing = pricing;
        r.deadline = deadline;
        r.specHash = specHash;
        r.sellers = sellers;
        r.quotes = new euint64[](n);
        emit RfqOpened(rfqId, pricing, deadline, specHash, sellers);
    }

    /// @notice Submit (or replace, before the deadline) an encrypted quote. Encrypt it for THIS contract with the
    ///         seller's own address as the user; the proof must not be empty.
    function submitQuote(uint256 rfqId, externalEuint64 encQuote, bytes calldata inputProof) external {
        Request storage r = _open(rfqId);
        if (block.timestamp >= r.deadline) revert DeadlinePassed(rfqId, r.deadline);
        uint256 i = _sellerIndex(r, rfqId, msg.sender);
        if (inputProof.length == 0) revert EmptyProof();
        euint64 q = FHE.fromExternal(encQuote, inputProof);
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
        emit RfqCancelled(rfqId);
    }

    /// @notice Settle after the deadline: pick the winner under FHE, pay once through Stipend into escrow, forward
    ///         to every seller that quoted `isWinner ? received : 0`. Reverts (and the RFQ stays open) if Stipend
    ///         refuses publicly (paused, revoked, expired, payment limit reached, operator missing).
    /// @dev No branch depends on an encrypted value. The only public branches are on the number of quotes and the
    ///      pricing mode, both public. With a single quote there is no second price: the sole seller is paid its
    ///      own quote (first price), and it knows it was alone because `quoteCount` is public.
    function settle(uint256 rfqId) external onlyOwnerOrOperator nonReentrant returns (euint64 received) {
        Request storage r = _open(rfqId);
        if (block.timestamp < r.deadline) revert DeadlineNotReached(rfqId, r.deadline);
        uint256 k = r.quoteCount;
        if (k == 0) revert NoQuotes(rfqId);
        uint256 id = allowanceId;
        if (id == 0) revert AllowanceNotBound();
        r.status = Status.Settled;

        (uint256[] memory idx, euint64[] memory q) = _quoted(r, k);
        (ebool[] memory win, euint64 price) = _rank(q, r.pricing);

        // One Stipend payment into escrow, then forward.
        received = _payEscrow(id, price, invoiceIdOf(rfqId));
        r.received = received;

        _forward(r, idx, win, received);
        emit RfqSettled(rfqId, uint8(k), received);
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

    function _sellerIndex(Request storage r, uint256 rfqId, address who) private view returns (uint256) {
        uint256 n = r.sellers.length;
        for (uint256 i = 0; i < n; ++i) {
            if (r.sellers[i] == who) return i;
        }
        revert NotASeller(rfqId, who);
    }

    /// @dev Stipend imports `price` with an EMPTY proof: it accepts a handle the caller (this contract) is allowed on,
    ///      once this contract grants Stipend transient access to it. `price` is fresh, so Stipend does not hold it.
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
    ///      One-hot flags make the forwards sum to `received`, so the escrow never pays out more than it received.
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
