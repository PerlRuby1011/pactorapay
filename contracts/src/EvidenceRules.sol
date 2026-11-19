// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ProofPayTypes as T} from "./ProofPayTypes.sol";

/// @title Pure classification of an authentic temperature report against invoice terms.
/// @dev Well-formedness (ordering, future timestamps) is checked by the escrow before this runs.
library EvidenceRules {
    /// @return reasons 0 when the report satisfies the terms; otherwise a bitmask of adverse reasons.
    function classify(T.InvoiceTerms storage terms, T.TemperatureReport calldata r, uint256 nowTs)
        internal
        view
        returns (uint8 reasons)
    {
        if (r.observedMinTenthsC < terms.minTempTenthsC || r.observedMaxTenthsC > terms.maxTempTenthsC) {
            reasons |= T.REASON_EXCURSION;
        }
        if (r.coverageStart > terms.coverageStart || r.coverageEnd < terms.coverageEnd) {
            reasons |= T.REASON_COVERAGE_GAP;
        }
        if (nowTs - r.issuedAt > terms.maxReportAge) {
            reasons |= T.REASON_STALE;
        }
    }
}
