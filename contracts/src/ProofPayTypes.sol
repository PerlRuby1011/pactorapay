// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title ProofPay shared types, constants and EIP-712 type strings (contract version 1).
/// @dev The type strings here are canonical; packages/proofpay-core mirrors them and tests assert equality.
library ProofPayTypes {
    enum State {
        None,
        Created,
        Funded,
        EvidenceRequested,
        ReviewRequired,
        Released,
        Refunded
    }

    enum TimeoutOutcome {
        RefundBuyer,
        ReleaseSupplier
    }

    // ---- agent action bits ----
    uint8 internal constant ACTION_PURCHASE = 1;
    uint8 internal constant ACTION_SUBMIT = 2;
    uint8 internal constant ACTION_REQUEST_REVIEW = 4;
    uint8 internal constant ACTION_MASK = 7;

    // ---- review policy bits ----
    uint8 internal constant POLICY_REVIEWER_MAY_RELEASE = 1;
    uint8 internal constant POLICY_REVIEWER_MAY_REFUND = 2;
    uint8 internal constant POLICY_MASK = 3;

    // ---- reason codes (bitmask) ----
    uint8 internal constant REASON_EXCURSION = 1;
    uint8 internal constant REASON_COVERAGE_GAP = 2;
    uint8 internal constant REASON_STALE = 4;
    uint8 internal constant REASON_PROVIDER_NON_DELIVERY = 16;
    uint8 internal constant REASON_AGENT_ESCALATION = 32;
    uint8 internal constant REASON_BUYER_ESCALATION = 64;
    uint8 internal constant ESCALATION_MASK = 16 | 32 | 64;

    // ---- refund / release reason codes for events ----
    uint8 internal constant FINAL_EVIDENCE_ACCEPTED = 1;
    uint8 internal constant FINAL_REVIEWER_RELEASE = 2;
    uint8 internal constant FINAL_REVIEWER_REFUND = 3;
    uint8 internal constant FINAL_REVIEW_TIMEOUT = 4;
    uint8 internal constant FINAL_SETTLEMENT_DEADLINE = 5;
    uint8 internal constant FINAL_CANCELLED_UNFUNDED = 6;

    /// @notice Terms fixed at creation. Never mutable afterwards.
    struct InvoiceTerms {
        address supplier;
        address reviewer;
        address provider; // evidence payment address
        address providerSigner; // EIP-712 signer of quotes and reports
        uint128 principal;
        bytes32 shipmentId;
        bytes32 evidenceType;
        int32 minTempTenthsC;
        int32 maxTempTenthsC;
        uint64 coverageStart;
        uint64 coverageEnd;
        uint64 settlementDeadline;
        uint32 maxReportAge;
        uint32 reviewWindow;
        uint8 reviewPolicy;
        TimeoutOutcome reviewTimeoutOutcome;
    }

    struct Grant {
        address agent;
        uint8 actions;
        uint32 version;
        uint64 expiry;
        uint128 perPurchaseCap;
        uint128 totalCap;
        uint128 spent;
    }

    struct Invoice {
        InvoiceTerms terms;
        address buyer;
        State state;
        uint8 reviewReasons;
        uint64 reviewRequestedAt;
        uint128 budgetDeposited;
        uint128 budgetSpent;
        uint128 budgetWithdrawn;
        Grant grant;
    }

    struct Purchase {
        uint256 invoiceId;
        uint128 price;
        uint32 grantVersion;
        bool reportSubmitted;
    }

    struct EvidenceQuote {
        uint256 invoiceId;
        bytes32 shipmentId;
        bytes32 evidenceType;
        address provider;
        address signer;
        address agent;
        uint32 grantVersion;
        uint256 price;
        bytes32 requestId;
        uint64 expiry;
    }

    struct TemperatureReport {
        uint256 invoiceId;
        bytes32 shipmentId;
        bytes32 evidenceType;
        address provider;
        bytes32 requestId;
        int32 observedMinTenthsC;
        int32 observedMaxTenthsC;
        uint64 coverageStart;
        uint64 coverageEnd;
        uint64 issuedAt;
        bytes32 rawDataHash;
        bytes32 nonce;
    }

    string internal constant QUOTE_TYPE =
        "EvidenceQuote(uint256 invoiceId,bytes32 shipmentId,bytes32 evidenceType,address provider,address signer,address agent,uint32 grantVersion,uint256 price,bytes32 requestId,uint64 expiry)";
    string internal constant REPORT_TYPE =
        "TemperatureReport(uint256 invoiceId,bytes32 shipmentId,bytes32 evidenceType,address provider,bytes32 requestId,int32 observedMinTenthsC,int32 observedMaxTenthsC,uint64 coverageStart,uint64 coverageEnd,uint64 issuedAt,bytes32 rawDataHash,bytes32 nonce)";

    bytes32 internal constant QUOTE_TYPEHASH = keccak256(bytes(QUOTE_TYPE));
    bytes32 internal constant REPORT_TYPEHASH = keccak256(bytes(REPORT_TYPE));

    function hashQuote(EvidenceQuote calldata q) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                QUOTE_TYPEHASH,
                q.invoiceId,
                q.shipmentId,
                q.evidenceType,
                q.provider,
                q.signer,
                q.agent,
                q.grantVersion,
                q.price,
                q.requestId,
                q.expiry
            )
        );
    }

    function hashReport(TemperatureReport calldata r) internal pure returns (bytes32) {
        // Split encoding keeps the stack shallow; equivalent to a single abi.encode of all fields
        // because every member is a static 32-byte word.
        bytes memory head = abi.encode(
            REPORT_TYPEHASH, r.invoiceId, r.shipmentId, r.evidenceType, r.provider, r.requestId
        );
        bytes memory tail = abi.encode(
            r.observedMinTenthsC,
            r.observedMaxTenthsC,
            r.coverageStart,
            r.coverageEnd,
            r.issuedAt,
            r.rawDataHash,
            r.nonce
        );
        return keccak256(bytes.concat(head, tail));
    }
}
