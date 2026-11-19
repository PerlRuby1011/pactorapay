# Invoice state transition table

Contract: `ProofPayEscrow` (schema/contract version `1`). Source of truth for financial state.
Terminal states: `Released`, `Refunded`. Every row below is the *complete* set of permitted edges;
any other call on an invoice reverts without changing state.

Notation: `now` = `block.timestamp`; `SD` = settlementDeadline; `RD` = reviewRequestedAt + reviewWindow;
`grant ok(A)` = caller is the current grant's agent, grant not revoked, `now <= grant.expiry`,
and action bit `A` is set. "Paused?" = whether the edge is blocked while the contract is paused.

| # | From | Action | Caller | Conditions | To | Token movement | Event | Paused? |
|---|------|--------|--------|------------|----|----------------|-------|---------|
| 1 | — | `createInvoice(terms)` | anyone (becomes buyer) | terms valid (see below) | Created | none | `InvoiceCreated` | blocked |
| 2 | Created | `fundPrincipal` | buyer | `now < SD` | Funded | buyer → escrow: principal | `PrincipalFunded` | blocked |
| 3 | Created, Funded, EvidenceRequested, ReviewRequired | `fundEvidenceBudget(amount)` | buyer | `amount > 0` | (unchanged) | buyer → escrow: amount | `EvidenceBudgetFunded` | blocked |
| 4 | any non-terminal | `grantAgent(...)` | buyer | agent ∉ {0, buyer, supplier, reviewer, provider, providerSigner}; `expiry > now`; caps coherent | (unchanged) | none | `AgentGranted(version)` | blocked |
| 5 | any | `revokeAgent` | buyer | — | (unchanged) | none | `AgentRevoked(version)` | **allowed** |
| 6 | Funded, EvidenceRequested | `purchaseEvidence(quote, sig)` | agent | grant ok(PURCHASE); `now <= SD`; quote valid (see below); caps & budget | EvidenceRequested | escrow → **invoice provider**: quote.price (from evidence budget only) | `EvidencePurchased` | blocked |
| 7a | EvidenceRequested | `submitEvidence(report, sig)` | agent | grant ok(SUBMIT); purchase made under current grant version; report valid; **no adverse reasons** | Released | escrow → **supplier**: principal | `EvidenceSubmitted`, `Released` | blocked |
| 7b | EvidenceRequested | `submitEvidence(report, sig)` | agent | as 7a, adverse reasons ≠ 0 | ReviewRequired | none | `EvidenceSubmitted`, `ReviewRequested` | blocked |
| 7c | EvidenceRequested, ReviewRequired | `submitEvidence(report, sig)` | reviewer | report valid (any paid request of this invoice); pass → Released, adverse → ReviewRequired (window restarts) | Released / ReviewRequired | as 7a/7b | as 7a/7b | blocked |
| 8 | EvidenceRequested | `requestReview(reason)` | agent with REQUEST_REVIEW, or buyer | reason is an escalation code | ReviewRequired | none | `ReviewRequested` | allowed |
| 9 | ReviewRequired | `resolveReview(true)` | reviewer | policy `REVIEWER_MAY_RELEASE` | Released | escrow → supplier: principal | `Released` | allowed |
| 10 | ReviewRequired | `resolveReview(false)` | reviewer | policy `REVIEWER_MAY_REFUND` | Refunded | escrow → buyer: principal | `Refunded` | allowed |
| 11 | ReviewRequired | `reviewerRequestEvidence` | reviewer | — | EvidenceRequested | none | `ReviewerRequestedEvidence` | allowed |
| 12 | ReviewRequired | `finalizeReviewTimeout` | buyer or supplier | `now > RD` | Refunded **or** Released per creation-time `reviewTimeoutOutcome` | escrow → buyer or supplier: principal | `Refunded` / `Released` | allowed |
| 13 | Funded, EvidenceRequested | `claimDeadlineRefund` | buyer | `now > SD` | Refunded | escrow → buyer: principal | `Refunded` | allowed |
| 14 | Created | `cancelUnfunded` | buyer | — | Refunded | none | `Refunded` | allowed |
| 15 | Released, Refunded | `withdrawUnusedBudget` | buyer | unused budget > 0 | (unchanged) | escrow → buyer: deposited − spent − withdrawn | `EvidenceBudgetWithdrawn` | allowed |

## Creation-time term validation (row 1)

- supplier, reviewer, provider, providerSigner are non-zero.
- buyer, supplier, reviewer, provider are pairwise distinct.
- principal > 0, shipmentId ≠ 0, evidenceType ≠ 0.
- minTempTenthsC < maxTempTenthsC.
- now < coverageStart < coverageEnd ≤ settlementDeadline is **not** required: coverage can be in the past
  (the shipment already happened). Required: coverageStart < coverageEnd ≤ settlementDeadline and now < settlementDeadline.
- maxReportAge > 0, reviewWindow > 0.
- policy: at least one of `REVIEWER_MAY_RELEASE`, `REVIEWER_MAY_REFUND`; no unknown bits.

## Quote validity (row 6)

`EvidenceQuote{invoiceId, shipmentId, evidenceType, provider, signer, agent, grantVersion, price, requestId, expiry}`:
fields equal the invoice's fixed terms; `agent == msg.sender`; `grantVersion == current grant version`;
`now <= expiry`; `requestId ≠ 0` and never used by any invoice; `0 < price <= perPurchaseCap`;
`grant.spent + price <= totalCap`; `price <= unused evidence budget`; EIP-712 signature recovers to the
invoice's `providerSigner`. Request ID is consumed in the same transaction as the transfer.

## Report validity and classification (row 7)

Rejected (revert, nothing consumed): wrong invoice/shipment/type/provider; request ID not purchased for this
invoice; report already submitted for that request; nonce already used for this invoice; agent submitting a
report bought under an older grant version; `observedMin > observedMax`; `coverageStart >= coverageEnd`;
`coverageEnd > issuedAt`; `issuedAt > now`; signature does not recover to `providerSigner`.

Authentic but adverse (state → ReviewRequired, bitmask reason):

| Bit | Code | Meaning |
|-----|------|---------|
| 1 | `EXCURSION` | observedMin < minTempTenthsC or observedMax > maxTempTenthsC |
| 2 | `COVERAGE_GAP` | report window does not fully cover [coverageStart, coverageEnd] |
| 4 | `STALE` | now − issuedAt > maxReportAge |
| 16 | `PROVIDER_NON_DELIVERY` | escalation: paid but report not retrievable |
| 32 | `AGENT_ESCALATION` | escalation: agent cannot proceed safely |
| 64 | `BUYER_ESCALATION` | escalation raised by buyer |

## Safe exits while paused

Pause blocks new invoices, funding, grants, purchases and evidence submission (which can auto-release).
It never blocks: revocation, reviewer decisions, review-timeout finalization, deadline refunds, cancelling
unfunded invoices, or withdrawing unused budget. The pauser has no function that moves tokens.

Every funded, non-terminal state has a time-based exit (rows 12 and 13), so funds cannot be locked
indefinitely by an absent reviewer or agent, assuming the token itself keeps working (see THREAT_MODEL).
