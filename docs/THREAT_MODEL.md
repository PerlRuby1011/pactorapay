# Threat model and trust boundaries

## What a signed report attests to

A valid report attests that the **holder of the invoice's provider signing key asserted** these
temperature fields for this invoice, shipment and paid request. It does **not** prove physical shipment
conditions. In this project we operate the DEMO provider ourselves, so it is not independent validation.
All shipment data is synthetic and labelled `DEMO`. The workflow is illustrative and establishes no
regulatory compliance.

## Assets

Escrowed principal, evidence budget, provider signing key, agent key, buyer/reviewer wallets,
report payloads (off-chain), operation journal integrity.

## Actors and what they can do

| Actor | Can | Cannot |
|-------|-----|--------|
| Buyer | create/fund invoices, grant/revoke the agent, claim deadline refunds, withdraw unused budget | change terms after creation, redirect principal to anyone but supplier/self |
| Supplier | receive principal on passing evidence or review release; finalize review timeout | touch evidence budget |
| Agent (Claude or rule-based fallback) | buy evidence from the **fixed** provider at a **provider-signed** price within caps; submit reports; request review | choose payee, price or provider; grant itself authority; change caps, reviewer or terms; approve its own exception; move principal |
| Reviewer | release/refund under the creation-time policy; ask for more evidence; submit evidence | change terms; act as agent |
| Provider | sign quotes and reports; receive evidence payments | receive principal; spend beyond the signed price |
| Pauser (deployer) | pause/unpause new activity | move any funds; block exits |

## Threats and mitigations

| ID | Threat | Mitigation | Residual |
|----|--------|------------|----------|
| T1 | Prompt injection in report text asks the agent to pay someone else | Agent has no transfer/payee tool; `purchaseEvidence` pays only `invoice.provider` and only a provider-signed price; report text is delimited and treated as data | Model may still *say* odd things; it cannot move funds outside the contract rules |
| T2 | Agent key compromise | Per-invoice grant: caps, expiry, action bits; buyer revocation; principal unreachable | Up to `totalCap` of evidence budget can be spent on genuine provider quotes |
| T3 | Quote replay (other invoice, chain, contract, grant generation) | EIP-712 domain (chainId + verifying contract); quote binds invoiceId, agent, grantVersion; requestId consumed once | — |
| T4 | Report replay / forgery | Domain separation; binds invoice/shipment/type/provider/requestId; per-invoice nonce; one report per paid request; signature checked **before** any consumption so garbage cannot burn a real report | Provider key compromise lets attacker forge reports for invoices naming that signer |
| T5 | Provider non-delivery after payment | Not prevented (no fair exchange). Surfaced in UI; agent/buyer can `requestReview(PROVIDER_NON_DELIVERY)`; budget caps bound loss; retrieval failure never triggers automatic repayment | Paid amount may be lost |
| T6 | Duplicate payment after crash/timeout | Operation journal written before submission; request IDs are unique on-chain; reconciliation reads receipts/logs/`purchases(requestId)` before any resubmission | — |
| T7 | Reentrancy via token | `nonReentrant` on all token-moving functions, CEI ordering, SafeERC20; tested with a reentrant mock token | — |
| T8 | Fee-on-transfer / rebasing token accounting | Single immutable token; deposits check exact balance delta; aggregate liabilities tracked; solvency view | Rebasing not supported |
| T9 | Absent reviewer / lost agent → stuck funds | Time-based exits: deadline refund and review-timeout finalization; both work while paused | — |
| T10 | tUSD8 is an upgradeable proxy controlled by its admin | Out of our control; documented; transfers use SafeERC20 | Token admin could freeze/alter behavior |
| T11 | Report retrieval by a stranger who saw the public payment event | Retrieval requires a challenge signature by the invoice buyer or the paying agent, bound to requestId, expiry and audience | — |
| T12 | SSRF / hostile provider responses | Provider URL from config allowlist only, no redirects followed, response size limits, timeouts, zod schema validation | — |
| T13 | Off-chain privilege escalation via API | Wallet-challenge sessions (nonce + expiry), per-invoice authorization, origin allowlist, rate and size limits; chain re-read before every mutation | — |
| T14 | Secrets leak | `.env` git-ignored, `.env.example` only; gitleaks in CI; logger redacts key-like fields; keys never reach the browser bundle | — |

## Public data

Invoice terms, report summaries in calldata (temperatures, windows, timestamps), reason codes and
`rawDataHash` are public on-chain. Raw logs stay off-chain in the provider. A hash does not by itself
guarantee confidentiality (low-entropy data can be brute-forced).

## Not claimed

No external audit. No end-to-end post-quantum security (only an off-chain-verified ML-DSA-65 report attestation, committed on-chain via the report nonce; see SECURITY.md). No immunity to prompt injection. No fair exchange
with the provider. Contract-enforced agent grants are PactoraPay's own mechanism, not QDay-native session keys.
