// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

import {ProofPayTypes as T} from "./ProofPayTypes.sol";
import {EvidenceRules} from "./EvidenceRules.sol";

/// @title ProofPayEscrow
/// @notice Invoice escrow whose principal is released to a fixed supplier only on acceptable signed
///         evidence (or a reviewer decision), with a separate, capped evidence budget an authorized agent
///         may spend on provider-signed quotes. Non-upgradeable. See docs/STATE_TABLE.md.
/// @dev The owner is a pauser only: no owner function moves tokens.
contract ProofPayEscrow is EIP712, ReentrancyGuard, Pausable, Ownable2Step {
    using SafeERC20 for IERC20;

    uint256 public constant CONTRACT_VERSION = 1;

    IERC20 public immutable token;

    uint256 public invoiceCount;
    /// @notice Sum of all principal held plus all unused evidence budgets.
    uint256 public totalLiabilities;

    mapping(uint256 => T.Invoice) internal _invoices;
    /// @notice requestId => purchase record (global namespace: a requestId can be bought once, ever).
    mapping(bytes32 => T.Purchase) internal _purchases;
    /// @notice invoiceId => report nonce => consumed.
    mapping(uint256 => mapping(bytes32 => bool)) public reportNonceUsed;

    // ---------------------------------------------------------------- errors
    error InvalidTerms(uint8 code);
    error InvalidState(T.State current);
    error Unauthorized();
    error DeadlinePassed();
    error DeadlineNotReached();
    error InvalidAmount();
    error UnsupportedTokenBehavior();
    error GrantInvalid(uint8 code);
    error QuoteInvalid(uint8 code);
    error ReportInvalid(uint8 code);
    error InvalidSignature();
    error PolicyForbids();
    error NothingToWithdraw();

    // ---------------------------------------------------------------- events
    event InvoiceCreated(
        uint256 indexed invoiceId,
        address indexed buyer,
        address indexed supplier,
        address reviewer,
        address provider,
        address providerSigner,
        uint128 principal,
        bytes32 shipmentId,
        bytes32 evidenceType
    );
    event PrincipalFunded(uint256 indexed invoiceId, uint128 amount);
    event EvidenceBudgetFunded(uint256 indexed invoiceId, uint128 amount, uint128 totalDeposited);
    event AgentGranted(
        uint256 indexed invoiceId,
        address indexed agent,
        uint32 version,
        uint8 actions,
        uint64 expiry,
        uint128 perPurchaseCap,
        uint128 totalCap
    );
    event AgentRevoked(uint256 indexed invoiceId, address indexed agent, uint32 newVersion);
    event EvidencePurchased(
        uint256 indexed invoiceId,
        bytes32 indexed requestId,
        address indexed provider,
        address agent,
        uint128 price,
        uint32 grantVersion
    );
    event EvidenceSubmitted(
        uint256 indexed invoiceId,
        bytes32 indexed requestId,
        address indexed submitter,
        bytes32 reportDigest,
        bytes32 rawDataHash,
        uint8 reasons
    );
    event ReviewRequested(uint256 indexed invoiceId, uint8 reasons, uint64 reviewDeadline);
    event ReviewerRequestedEvidence(uint256 indexed invoiceId);
    event Released(uint256 indexed invoiceId, address indexed supplier, uint128 amount, uint8 finalReason);
    event Refunded(uint256 indexed invoiceId, address indexed buyer, uint128 amount, uint8 finalReason);
    event EvidenceBudgetWithdrawn(uint256 indexed invoiceId, address indexed buyer, uint128 amount);

    constructor(IERC20 token_, address pauser) EIP712("ProofPayEscrow", "1") Ownable(pauser) {
        if (address(token_) == address(0)) revert InvalidTerms(0);
        token = token_;
    }

    // ================================================================ buyer: lifecycle

    function createInvoice(T.InvoiceTerms calldata t) external whenNotPaused returns (uint256 id) {
        _validateTerms(t);
        id = ++invoiceCount;
        T.Invoice storage inv = _invoices[id];
        inv.terms = t;
        inv.buyer = msg.sender;
        inv.state = T.State.Created;
        emit InvoiceCreated(
            id,
            msg.sender,
            t.supplier,
            t.reviewer,
            t.provider,
            t.providerSigner,
            t.principal,
            t.shipmentId,
            t.evidenceType
        );
    }

    function fundPrincipal(uint256 id) external nonReentrant whenNotPaused {
        T.Invoice storage inv = _onlyBuyer(id);
        if (inv.state != T.State.Created) revert InvalidState(inv.state);
        if (block.timestamp >= inv.terms.settlementDeadline) revert DeadlinePassed();
        uint128 amount = inv.terms.principal;
        inv.state = T.State.Funded;
        totalLiabilities += amount;
        emit PrincipalFunded(id, amount);
        _pull(msg.sender, amount);
    }

    function fundEvidenceBudget(uint256 id, uint128 amount) external nonReentrant whenNotPaused {
        T.Invoice storage inv = _onlyBuyer(id);
        if (_isTerminal(inv.state)) revert InvalidState(inv.state);
        if (amount == 0) revert InvalidAmount();
        inv.budgetDeposited += amount;
        totalLiabilities += amount;
        emit EvidenceBudgetFunded(id, amount, inv.budgetDeposited);
        _pull(msg.sender, amount);
    }

    function grantAgent(
        uint256 id,
        address agent,
        uint8 actions,
        uint64 expiry,
        uint128 perPurchaseCap,
        uint128 totalCap
    ) external whenNotPaused {
        T.Invoice storage inv = _onlyBuyer(id);
        if (_isTerminal(inv.state)) revert InvalidState(inv.state);
        T.InvoiceTerms storage t = inv.terms;
        if (
            agent == address(0) || agent == inv.buyer || agent == t.supplier || agent == t.reviewer
                || agent == t.provider || agent == t.providerSigner
        ) revert GrantInvalid(1);
        if (actions == 0 || actions & ~T.ACTION_MASK != 0) revert GrantInvalid(2);
        if (expiry <= block.timestamp) revert GrantInvalid(3);
        if (perPurchaseCap > totalCap) revert GrantInvalid(4);
        if (actions & T.ACTION_PURCHASE != 0 && perPurchaseCap == 0) revert GrantInvalid(5);

        T.Grant storage g = inv.grant;
        uint32 version = g.version + 1;
        inv.grant = T.Grant({
            agent: agent,
            actions: actions,
            version: version,
            expiry: expiry,
            perPurchaseCap: perPurchaseCap,
            totalCap: totalCap,
            spent: 0
        });
        emit AgentGranted(id, agent, version, actions, expiry, perPurchaseCap, totalCap);
    }

    /// @notice Always available, including while paused and in terminal states.
    function revokeAgent(uint256 id) external {
        T.Invoice storage inv = _onlyBuyer(id);
        T.Grant storage g = inv.grant;
        address old = g.agent;
        uint32 version = g.version + 1;
        inv.grant = T.Grant({
            agent: address(0),
            actions: 0,
            version: version,
            expiry: 0,
            perPurchaseCap: 0,
            totalCap: 0,
            spent: 0
        });
        emit AgentRevoked(id, old, version);
    }

    function cancelUnfunded(uint256 id) external {
        T.Invoice storage inv = _onlyBuyer(id);
        if (inv.state != T.State.Created) revert InvalidState(inv.state);
        inv.state = T.State.Refunded;
        emit Refunded(id, inv.buyer, 0, T.FINAL_CANCELLED_UNFUNDED);
    }

    function claimDeadlineRefund(uint256 id) external nonReentrant {
        T.Invoice storage inv = _onlyBuyer(id);
        if (inv.state != T.State.Funded && inv.state != T.State.EvidenceRequested) {
            revert InvalidState(inv.state);
        }
        if (block.timestamp <= inv.terms.settlementDeadline) revert DeadlineNotReached();
        _refund(id, inv, T.FINAL_SETTLEMENT_DEADLINE);
    }

    function withdrawUnusedBudget(uint256 id) external nonReentrant {
        T.Invoice storage inv = _onlyBuyer(id);
        if (!_isTerminal(inv.state)) revert InvalidState(inv.state);
        uint128 amount = _unusedBudget(inv);
        if (amount == 0) revert NothingToWithdraw();
        inv.budgetWithdrawn += amount;
        totalLiabilities -= amount;
        emit EvidenceBudgetWithdrawn(id, inv.buyer, amount);
        token.safeTransfer(inv.buyer, amount);
    }

    // ================================================================ agent

    function purchaseEvidence(uint256 id, T.EvidenceQuote calldata q, bytes calldata sig)
        external
        nonReentrant
        whenNotPaused
    {
        T.Invoice storage inv = _invoice(id);
        if (inv.state != T.State.Funded && inv.state != T.State.EvidenceRequested) {
            revert InvalidState(inv.state);
        }
        T.InvoiceTerms storage t = inv.terms;
        if (block.timestamp > t.settlementDeadline) revert DeadlinePassed();
        T.Grant storage g = _requireAgent(inv, T.ACTION_PURCHASE);

        if (q.invoiceId != id || q.shipmentId != t.shipmentId || q.evidenceType != t.evidenceType) {
            revert QuoteInvalid(1);
        }
        if (q.provider != t.provider || q.signer != t.providerSigner) revert QuoteInvalid(2);
        if (q.agent != msg.sender || q.grantVersion != g.version) revert QuoteInvalid(3);
        if (block.timestamp > q.expiry) revert QuoteInvalid(4);
        if (q.requestId == bytes32(0) || _purchases[q.requestId].invoiceId != 0) revert QuoteInvalid(5);
        if (q.price == 0 || q.price > g.perPurchaseCap) revert QuoteInvalid(6);
        // casting to 'uint128' is safe because q.price <= g.perPurchaseCap, which is a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        uint128 price = uint128(q.price);
        if (g.spent + price > g.totalCap) revert QuoteInvalid(7);
        if (price > _unusedBudget(inv)) revert QuoteInvalid(8);
        _requireSignature(T.hashQuote(q), sig, t.providerSigner);

        // effects
        _purchases[q.requestId] =
            T.Purchase({invoiceId: id, price: price, grantVersion: g.version, reportSubmitted: false});
        g.spent += price;
        inv.budgetSpent += price;
        totalLiabilities -= price;
        inv.state = T.State.EvidenceRequested;
        emit EvidencePurchased(id, q.requestId, t.provider, msg.sender, price, g.version);

        // interaction: only ever to the invoice's fixed provider
        token.safeTransfer(t.provider, price);
    }

    function submitEvidence(uint256 id, T.TemperatureReport calldata r, bytes calldata sig)
        external
        nonReentrant
        whenNotPaused
    {
        T.Invoice storage inv = _invoice(id);
        T.InvoiceTerms storage t = inv.terms;
        bool byReviewer = msg.sender == t.reviewer;
        if (byReviewer) {
            if (inv.state != T.State.EvidenceRequested && inv.state != T.State.ReviewRequired) {
                revert InvalidState(inv.state);
            }
        } else {
            if (inv.state != T.State.EvidenceRequested) revert InvalidState(inv.state);
            _requireAgent(inv, T.ACTION_SUBMIT);
        }
        if (block.timestamp > t.settlementDeadline) revert DeadlinePassed();

        if (r.invoiceId != id || r.shipmentId != t.shipmentId || r.evidenceType != t.evidenceType) {
            revert ReportInvalid(1);
        }
        if (r.provider != t.provider) revert ReportInvalid(2);
        T.Purchase storage p = _purchases[r.requestId];
        if (p.invoiceId != id) revert ReportInvalid(3);
        if (p.reportSubmitted) revert ReportInvalid(4);
        if (!byReviewer && p.grantVersion != inv.grant.version) revert ReportInvalid(5);
        if (reportNonceUsed[id][r.nonce]) revert ReportInvalid(6);
        if (r.observedMinTenthsC > r.observedMaxTenthsC) revert ReportInvalid(7);
        if (r.coverageStart >= r.coverageEnd || r.coverageEnd > r.issuedAt) revert ReportInvalid(8);
        if (r.issuedAt > block.timestamp) revert ReportInvalid(9);
        bytes32 digest = _hashTypedDataV4(T.hashReport(r));
        _requireDigestSigner(digest, sig, t.providerSigner);

        // effects (only after authenticity is established)
        p.reportSubmitted = true;
        reportNonceUsed[id][r.nonce] = true;
        uint8 reasons = EvidenceRules.classify(t, r, block.timestamp);
        emit EvidenceSubmitted(id, r.requestId, msg.sender, digest, r.rawDataHash, reasons);

        if (reasons == 0) {
            _release(id, inv, T.FINAL_EVIDENCE_ACCEPTED);
        } else {
            _enterReview(id, inv, reasons);
        }
    }

    /// @notice Escalate to human review (e.g. paid report not delivered). Agent needs REQUEST_REVIEW.
    function requestReview(uint256 id, uint8 reason) external {
        T.Invoice storage inv = _invoice(id);
        if (inv.state != T.State.EvidenceRequested) revert InvalidState(inv.state);
        if (reason == 0 || reason & ~T.ESCALATION_MASK != 0) revert InvalidAmount();
        if (msg.sender == inv.buyer) {
            // buyer may escalate with any escalation code
        } else {
            _requireAgent(inv, T.ACTION_REQUEST_REVIEW);
            if (reason == T.REASON_BUYER_ESCALATION) revert Unauthorized();
        }
        _enterReview(id, inv, reason);
    }

    // ================================================================ reviewer

    function resolveReview(uint256 id, bool release) external nonReentrant {
        T.Invoice storage inv = _invoice(id);
        if (msg.sender != inv.terms.reviewer) revert Unauthorized();
        if (inv.state != T.State.ReviewRequired) revert InvalidState(inv.state);
        if (release) {
            if (inv.terms.reviewPolicy & T.POLICY_REVIEWER_MAY_RELEASE == 0) revert PolicyForbids();
            _release(id, inv, T.FINAL_REVIEWER_RELEASE);
        } else {
            if (inv.terms.reviewPolicy & T.POLICY_REVIEWER_MAY_REFUND == 0) revert PolicyForbids();
            _refund(id, inv, T.FINAL_REVIEWER_REFUND);
        }
    }

    function reviewerRequestEvidence(uint256 id) external {
        T.Invoice storage inv = _invoice(id);
        if (msg.sender != inv.terms.reviewer) revert Unauthorized();
        if (inv.state != T.State.ReviewRequired) revert InvalidState(inv.state);
        inv.state = T.State.EvidenceRequested;
        inv.reviewReasons = 0;
        inv.reviewRequestedAt = 0;
        emit ReviewerRequestedEvidence(id);
    }

    /// @notice After the review window lapses, buyer or supplier applies the creation-time timeout outcome.
    function finalizeReviewTimeout(uint256 id) external nonReentrant {
        T.Invoice storage inv = _invoice(id);
        if (msg.sender != inv.buyer && msg.sender != inv.terms.supplier) revert Unauthorized();
        if (inv.state != T.State.ReviewRequired) revert InvalidState(inv.state);
        if (block.timestamp <= reviewDeadline(id)) revert DeadlineNotReached();
        if (inv.terms.reviewTimeoutOutcome == T.TimeoutOutcome.ReleaseSupplier) {
            _release(id, inv, T.FINAL_REVIEW_TIMEOUT);
        } else {
            _refund(id, inv, T.FINAL_REVIEW_TIMEOUT);
        }
    }

    // ================================================================ pauser

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ================================================================ views

    function getInvoice(uint256 id) external view returns (T.Invoice memory) {
        return _invoices[id];
    }

    function getPurchase(bytes32 requestId) external view returns (T.Purchase memory) {
        return _purchases[requestId];
    }

    function unusedBudget(uint256 id) external view returns (uint128) {
        return _unusedBudget(_invoices[id]);
    }

    function reviewDeadline(uint256 id) public view returns (uint64) {
        T.Invoice storage inv = _invoices[id];
        if (inv.state != T.State.ReviewRequired) return 0;
        return inv.reviewRequestedAt + inv.terms.reviewWindow;
    }

    function isSolvent() external view returns (bool) {
        return token.balanceOf(address(this)) >= totalLiabilities;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function quoteDigest(T.EvidenceQuote calldata q) external view returns (bytes32) {
        return _hashTypedDataV4(T.hashQuote(q));
    }

    function reportDigest(T.TemperatureReport calldata r) external view returns (bytes32) {
        return _hashTypedDataV4(T.hashReport(r));
    }

    function quoteTypehash() external pure returns (bytes32) {
        return T.QUOTE_TYPEHASH;
    }

    function reportTypehash() external pure returns (bytes32) {
        return T.REPORT_TYPEHASH;
    }

    // ================================================================ internal

    function _validateTerms(T.InvoiceTerms calldata t) internal view {
        if (
            t.supplier == address(0) || t.reviewer == address(0) || t.provider == address(0)
                || t.providerSigner == address(0)
        ) revert InvalidTerms(1);
        address b = msg.sender;
        if (
            t.supplier == b || t.reviewer == b || t.provider == b || t.reviewer == t.supplier
                || t.provider == t.supplier || t.provider == t.reviewer
        ) revert InvalidTerms(2);
        if (t.principal == 0) revert InvalidTerms(3);
        if (t.shipmentId == bytes32(0) || t.evidenceType == bytes32(0)) revert InvalidTerms(4);
        if (t.minTempTenthsC >= t.maxTempTenthsC) revert InvalidTerms(5);
        if (t.coverageStart >= t.coverageEnd || t.coverageEnd > t.settlementDeadline) revert InvalidTerms(6);
        if (t.settlementDeadline <= block.timestamp) revert InvalidTerms(7);
        if (t.maxReportAge == 0 || t.reviewWindow == 0) revert InvalidTerms(8);
        if (t.reviewPolicy == 0 || t.reviewPolicy & ~T.POLICY_MASK != 0) revert InvalidTerms(9);
    }

    function _invoice(uint256 id) internal view returns (T.Invoice storage inv) {
        inv = _invoices[id];
        if (inv.state == T.State.None) revert InvalidState(T.State.None);
    }

    function _onlyBuyer(uint256 id) internal view returns (T.Invoice storage inv) {
        inv = _invoice(id);
        if (msg.sender != inv.buyer) revert Unauthorized();
    }

    function _requireAgent(T.Invoice storage inv, uint8 action) internal view returns (T.Grant storage g) {
        g = inv.grant;
        if (g.agent == address(0) || msg.sender != g.agent) revert Unauthorized();
        if (block.timestamp > g.expiry) revert GrantInvalid(10);
        if (g.actions & action == 0) revert GrantInvalid(11);
    }

    function _requireSignature(bytes32 structHash, bytes calldata sig, address expected) internal view {
        _requireDigestSigner(_hashTypedDataV4(structHash), sig, expected);
    }

    function _requireDigestSigner(bytes32 digest, bytes calldata sig, address expected) internal pure {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, sig);
        if (err != ECDSA.RecoverError.NoError || recovered != expected) revert InvalidSignature();
    }

    function _enterReview(uint256 id, T.Invoice storage inv, uint8 reasons) internal {
        inv.state = T.State.ReviewRequired;
        inv.reviewReasons = reasons;
        // casting to 'uint64' is safe because block timestamps fit in uint64 for ~5e11 years
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 nowTs = uint64(block.timestamp);
        inv.reviewRequestedAt = nowTs;
        emit ReviewRequested(id, reasons, nowTs + inv.terms.reviewWindow);
    }

    function _release(uint256 id, T.Invoice storage inv, uint8 finalReason) internal {
        uint128 amount = inv.terms.principal;
        inv.state = T.State.Released;
        totalLiabilities -= amount;
        emit Released(id, inv.terms.supplier, amount, finalReason);
        token.safeTransfer(inv.terms.supplier, amount);
    }

    function _refund(uint256 id, T.Invoice storage inv, uint8 finalReason) internal {
        uint128 amount = inv.terms.principal;
        inv.state = T.State.Refunded;
        totalLiabilities -= amount;
        emit Refunded(id, inv.buyer, amount, finalReason);
        token.safeTransfer(inv.buyer, amount);
    }

    function _pull(address from, uint128 amount) internal {
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        if (token.balanceOf(address(this)) - before != amount) revert UnsupportedTokenBehavior();
    }

    function _unusedBudget(T.Invoice storage inv) internal view returns (uint128) {
        return inv.budgetDeposited - inv.budgetSpent - inv.budgetWithdrawn;
    }

    function _isTerminal(T.State s) internal pure returns (bool) {
        return s == T.State.Released || s == T.State.Refunded;
    }
}
