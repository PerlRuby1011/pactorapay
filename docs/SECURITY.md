# Security notes

No external audit has been performed. This document records our own design controls, test coverage and
analyzer triage. Threats and trust boundaries: [THREAT_MODEL.md](THREAT_MODEL.md).

## Controls by layer

| Layer | Control | Where tested |
|-------|---------|--------------|
| Contract | Principal only to fixed supplier or buyer; evidence budget separate per invoice; aggregate liabilities + `isSolvent()` | `Invariant.t.sol` (solvency, conservation, no stranger receives funds) |
| Contract | Agent grant: actions, expiry, per-purchase cap, total cap, version; agent cannot be a privileged party | `test_grant_*`, `test_actionBits_enforced`, `test_expiredGrant_rejected` |
| Contract | Quote: EIP-712 domain (chain + contract), binds invoice/agent/grant version/price/request ID/expiry | `test_quote_*` (wrong chain, wrong contract, edited price, replay) |
| Contract | Report: authenticity checked before any consumption; per-invoice nonces; one report per paid request | `test_report_malformedOrUnrelated_rejectsWithoutConsuming`, `test_report_replay_rejected` |
| Contract | Regrant does not revive old quotes or old-grant submissions | `test_regrant_doesNotReviveOldQuoteOrPurchase` |
| Contract | Pause blocks new activity; revocation, refunds, review exits remain | `test_pause_blocksNewActivity_keepsExits` |
| Contract | `nonReentrant`, CEI (events and state before transfers), SafeERC20, exact-delta deposits | `HostileToken.t.sol` (reentrant token, fee-on-transfer) |
| Agent | No transfer/payee/endpoint tools; strict zod schemas; allowed tools derived from chain state | `unit.test.ts` (schema boundary, situation rules) |
| Agent | Untrusted provider text is sanitized, delimited (`untrusted_*`) and never used for authority | `unit.test.ts`; demo `injection` scenario |
| Agent | LLM adapter: endpoint from config only, `redirect: 'error'`, 1 MiB response cap, timeouts, unknown tools and unparseable arguments stop the run, endpoint errors never fall back silently; optional API key only in a header and redacted from logs | `llm.test.ts` (incl. hostile scripted model that fabricates IDs and calls tools early: 0 tokens spent) |
| App | Write-ahead journal; no resubmission without reconciliation; per-wallet nonce serialization | `integration.test.ts` (crash, timeout, drop, replacement, reorg, concurrency) |
| Provider | Report access needs buyer/agent challenge signature, fresh nonce, confirmed payment and matching event | `integration.test.ts` (provider access control) |
| Provider client | Fixed origin, `redirect: 'error'`, 512 KiB cap, timeouts, schema + signature verification | `integration.test.ts` (redirect to metadata address refused) |
| API | Wallet-challenge sessions (single-use nonce, expiry), HttpOnly SameSite=Strict cookie, CSRF header, origin allowlist, per-invoice role checks, rate limits, body limits | `integration.test.ts` (API authorization) |
| Logs | Request logs record method, path, status and timing only; query strings (report-access signature, nonce, expiry) are never logged | `review-fixes.test.ts` |
| Repo | `.env` ignored; `.env.example`; gitleaks (CI, full history) + `scripts/scan-secrets.mjs --history`; logger redaction | CI; audit 2026-12-06: no secrets in tracked files or any commit, runtime key files 0600 and ignored, services bound to 127.0.0.1 |
| API | `/api/config` carries no key material | `integration.test.ts` |

## Abuse resistance: rate limits, waiting rooms, cross-site protections

| Concern | Control | Tested in |
|---------|---------|-----------|
| Request floods (per client) | `@fastify/rate-limit` per IP: global 240/min (app) / 60/min (provider), plus stricter per-route limits: sign-in 20/min, agent run/resume 10/min, attack harness 5/min, invoice list 30/min, detail 120/min, reports 30/min, live stream opens 20/min, provider quote 20/min, report 30/min (`src/adapters/http/hardening.ts` `RATE`) | `hardening.test.ts` (21st sign-in → 429) |
| Overload (all clients) | **API waiting room**: at most `APP_MAX_IN_FLIGHT` (64) concurrent requests (provider 32); overflow gets `503` + `Retry-After`; the UI shows "you are in the waiting room" and retries with backoff | `hardening.test.ts` (503 + Retry-After, recovery) |
| Expensive agent work | **Agent waiting room**: at most `AGENT_MAX_CONCURRENT` (2) workflows run at once; extra runs wait FIFO (status `queued`, position shown in UI, resumed after restart) | `hardening.test.ts` (capacity 1 → position 1, both settle) |
| Held-open connections | Live activity stream capped per client (`SSE_MAX_PER_CLIENT` 5) and in total (`SSE_MAX_TOTAL` 200) → `429` + `Retry-After` | `hardening.test.ts` |
| RPC amplification | Chain-heavy reads cached 1.5–3 s with single-flight (a burst costs one RPC round trip); log scans chunked and cached incrementally | `hardening.test.ts`, `logs.test.ts` |
| Large payloads | Body limits 16 KB (app) / 8 KB (provider); response caps 512 KB (provider client) / 1 MB (LLM client); timeouts on every outbound call | earlier suites |
| CSRF | SameSite=Strict HttpOnly session cookie + `x-csrf-token` + origin allowlist | `integration.test.ts` |
| XSS | React escaping only (no raw HTML anywhere); untrusted provider notes rendered as text; strict CSP | code review, CSP check |
| Clickjacking | `frame-ancestors 'none'` + `X-Frame-Options: DENY` on UI and API | `hardening.test.ts`, header check |
| Cross-origin reads | No CORS enabled (UI is same-origin via proxy); `Cross-Origin-Resource-Policy: same-origin` | — |
| Other headers | `nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cache-Control: no-store` on API | `hardening.test.ts` |

**Not claimed:** protection against volumetric / distributed DDoS. These controls protect a single instance from
abusive or bursty clients; a public deployment needs network-level protection (CDN, WAF, upstream rate limiting)
in front. The UI dev server allows `'unsafe-inline'` scripts for React's development refresh; a production build
served statically can drop it.

## Post-quantum readiness (what is and is not covered)

| Item | Status |
|------|--------|
| Evidence integrity | **ML-DSA-65 (FIPS 204) attestation** on every DEMO report, verified by the agent and reviewer against a **pinned** provider key; `PQ_ATTESTATION=required` refuses reports without a valid one. The on-chain report nonce = keccak256(signature), so anyone can check what was submitted (`scripts/verify-pq-attestation.ts`). Tests: `test/pq.test.ts` (tamper, wrong key, nonce binding, chain/contract separation, corrupted signature) and integration. |
| Hashes (keccak256) | Considered quantum-resistant at current security margins (Grover gives at most a quadratic speed-up). |
| On-chain verification of the report | Still **ECDSA** (`ecrecover`). A large quantum computer could forge an ECDSA report signature; the PQ attestation lets humans and agents detect that, but the contract alone would not. |
| Wallets, transactions, agent grant | **ECDSA** (EOAs). Not post-quantum. QDay's own PQ account/signing features are not verified by us. |
| Library | `@noble/post-quantum` 0.7.1, MIT; we are not aware of an independent audit. |

## Analyzer triage

### Slither 0.10.4 (run locally 2026-11-18, `--filter-paths "lib/|test/|src/mocks/"`), 11 results, none high

| Finding | Assessment |
|---------|-----------|
| `incorrect-equality`: `reasons == 0` in `submitEvidence` | False positive: `reasons` is a locally computed bitmask, not a balance. |
| `unused-return`: `ECDSA.tryRecover` third value | Intentional: the third value is the error argument; `err` and `recovered` are both checked. |
| `timestamp` (9 sites) | Accepted: deadlines and expiries are hours/days; sequencer timestamp skew of seconds does not change outcomes materially. Documented in STATE_TABLE. |
| `cyclomatic-complexity`: `submitEvidence` (15) | Accepted: each branch is a documented rejection rule; covered by unit + fuzz tests. |

No reentrancy, arbitrary-send or unprotected-function findings were reported. CI runs Slither with `--fail-high`.

### forge lint (Foundry 1.9.0)

| Lint | Assessment |
|------|-----------|
| `block-timestamp` | Same as Slither timestamp findings. |
| `reentrancy-events` | Fixed for transfers (events now precede `safeTransfer`/`_pull`). Remaining hits on `EvidenceSubmitted`/`ReviewRequested` follow only the `ecrecover` precompile; all paths are `nonReentrant`. |
| `unsafe-typecast` | Annotated: `uint128(q.price)` is bounded by a `uint128` cap; `uint64(block.timestamp)` cannot overflow in practice. |
| `incorrect-strict-equality` on balance delta | Intentional: rejects fee-on-transfer/rebasing behavior at deposit. |

## Known limitations (honest list)

- Provider non-delivery after payment is possible; loss is bounded by caps; escalation path exists. No fair exchange.
- The DEMO provider is operated by us. A signed report attests to conditions on behalf of its signer; it does not prove physical conditions.
- tUSD8 is an upgradeable proxy controlled by its admin (verified read-only); token behavior can change.
- Report summaries in calldata are public. `rawDataHash` is not a confidentiality guarantee.
- Prompt-injection resistance of the LLM is not claimed. Authority is enforced by tools and the contract regardless of model behavior.
- ECDSA only; no post-quantum claims.
- Local mode uses Anvil-unlocked accounts in the UI for convenience; Aevum mode uses the user's injected wallet.
