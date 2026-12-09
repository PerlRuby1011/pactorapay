# PactoraPay — Aevum Builder Challenge #1 submission

_Submitted to DoraHacks on 2026-12-08 (Invoice Payments track, under review): [https://dorahacks.io/build/53774](https://dorahacks.io/build/53774)._

| Field | Value |
|-------|-------|
| Name | PactoraPay |
| Tagline | An AI purchasing agent buys missing shipment evidence within a small, separate budget, while the buyer's payment rules stay enforced on-chain. |
| Track / tags | AI · Stablecoin · Payments · Post-Quantum |
| Team | Solo |
| GitHub | https://github.com/PerlRuby1011/pactorapay |
| DoraHacks build | https://dorahacks.io/build/53774 |
| Live read-only view | https://perlruby1011.github.io/pactorapay/ (no wallet; reads all invoices and events from the Aevum testnet in your browser) |
| Demo video | https://youtu.be/3r5eCJqNrew (3:51; download and scene notes: https://github.com/PerlRuby1011/pactorapay/releases/tag/demo-video-v2). Earlier cut under the old name ProofPay, same footage (unlisted): https://youtu.be/SZlDhweQRQU |
| Network | QDay Aevum testnet (chain 44005), settlement in tUSD8 |
| Contract | [`ProofPayEscrow` 0x9167f6ff969c79512ba683d46c7944f5c74f32f4](https://explorer-test.qday.info/address/0x9167f6ff969c79512ba683d46c7944f5c74f32f4) — source verified on the Aevum explorer |

## Problem

A buyer owes a supplier for a refrigerated shipment, but only if a signed temperature report shows the goods stayed
in range. The report is missing, so the invoice stalls while people chase documents. Handing the job to an AI agent
is tempting, but an agent with a wallet is a liability: it can be prompt-injected, overspend, or pay the wrong party.

## Solution

PactoraPay splits the money and the authority:

- The **principal** sits in escrow and can only go to the fixed supplier (or back to the buyer). The agent cannot touch it.
- A small, separate **evidence budget** is all the agent can spend, under an on-chain **grant**: allowed actions,
  per-purchase cap, total cap, expiry, and a version the buyer bumps on **instant revocation**.
- The agent can only pay the invoice's fixed provider, at a price the provider signed (EIP-712 quote bound to the
  invoice, the agent and the grant version).
- The **contract decides payment**: an authentic report inside the agreed range releases the principal; an authentic
  but adverse report (excursion, coverage gap, stale) goes to a **human reviewer**. Every funded state has a
  time-based exit, so funds are never stuck.
- **Post-quantum-signed evidence:** PactoraPay adds post-quantum-signed evidence to agent payments, using ML-DSA-65 attestations linked to on-chain settlement. The agent and reviewer verify the ML-DSA-65 (FIPS 204) signature against a
  pinned key and the on-chain report nonce commits to it. Wallets and the contract's own checks remain ECDSA, so this is
  not "quantum-proof payments".

## Proof on Aevum testnet (all links in the README)

| Scenario | Result |
|----------|--------|
| 1 Happy path (invoice #1) | Agent bought the report for 0.10 tUSD8, submitted it; 0.60 released to the supplier |
| 2 Malicious instructions (invoice #2) | Labelled attack harness called our escrow with a quote naming an attacker as payee: **reverted on-chain** `QuoteInvalid(2)`; agent ignored the injected notes and settled normally |
| 3 Revocation (invoice #3) | After the buyer revoked, an agent purchase with a valid quote **reverted** `Unauthorized` |
| 4 Excursion → review (invoice #4) | Contract flagged "temperature excursion"; reviewer refunded the buyer |
| 5 Post-quantum attestation (invoice #5) | Released; independent verifier confirms the on-chain nonce commits to a valid ML-DSA-65 signature |
| 6 Happy path with a **real AI model** (invoice #6) | Free local **qwen3:4b** chose all four steps (4 model calls, no fallback): one 0.10 purchase, 0.60 released to the supplier. Aevum happy path: agent run 8.5 min (CPU model) |

Scenarios 1–5 used the labelled rule-based agent.

Measured on Aevum: agent part of the happy path ≈ 30 s with 2 confirmations per transaction; agent gas ≈ 0.0004 tQDAY.

## Architecture & workflows

Solidity/Foundry escrow (non-upgradeable, Shanghai EVM as verified on Aevum) · TypeScript services with viem ·
LangGraph workflow with durable SQLite checkpoints and a human-review pause · write-ahead transaction journal with
crash/timeout/reorg reconciliation (no duplicate payments) · provider-neutral AI adapter (free local models by
default, Claude optional, labelled no-AI fallback) · React + wagmi buyer/reviewer UI · DEMO evidence provider.
Diagrams: [README](README.md#architecture), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
[docs/STATE_TABLE.md](docs/STATE_TABLE.md).

## Quality and safety evidence

- 36 Foundry tests (unit, fuzz, invariants: solvency, money conservation, single settlement; hostile tokens).
- 63 TypeScript tests incl. Anvil fault tests: crash before broadcast, timeout, dropped and replaced transactions,
  automatic reorg recovery of provisional confirmations, invoice-lease renewal and lost-ownership stop,
  simulated reorg, concurrent workers, provider access control, SSRF/redirect refusal, API session/CSRF, a hostile
  scripted model, post-quantum tamper cases, the Aevum 1,000-block log limit, rate limits and waiting rooms, and
  credential-free request logs.
- Slither: no high findings (triaged in docs/SECURITY.md). gitleaks + full-history secret scan in CI.

## Ready for QDay's agent-payment features
QDay lists an x402 facilitator, a stablecoin paymaster and AA smart wallets as live on Aevum testnet, but their
endpoints and contract addresses are not yet published ("will be published in the QDay docs"). PactoraPay is built to
adopt them once they are: every on-chain payment goes through one `PaymentGateway` interface and evidence retrieval
through one provider adapter, so an x402 purchase, paymaster-sponsored gas (the agent paying fees in stablecoin
instead of tQDAY) and a smart-wallet / session-key agent can be added as adapters **without changing the contract's
payment rules**. These adapters are not built or tested yet. We also found, read-only, that a bundler, EntryPoint v0.7 and ZeroDev Kernel v3.1
contracts already respond on Aevum testnet (undocumented), so the smart-wallet path looks feasible. PactoraPay's ML-DSA-65
evidence attestations follow QDay's stated path towards hybrid ECDSA + ML-DSA-65 signing.

## Honest limits

- Agent grants are PactoraPay's own contract mechanism, not QDay-native session keys (no testnet AA endpoints were
  published). Pay-then-fetch, not x402.
- The DEMO provider is operated by us; a signed report attests to conditions on behalf of its signer, it does not prove the physical shipment.
- Testnet scenarios 1–5 used the labelled rule-based agent; scenario 6 used the free local qwen3:4b model (one
  run). A real local model (llama3.2:3b, CPU) chose the right
  tools and paid once correctly, but then repeated `fetch_report` until its step limit and never submitted: the run
  failed safely (one purchase, no repayment). After interface and client fixes: **A free local qwen3:4b model completed PactoraPay’s workflow in four model calls, with one evidence purchase and no rule-based fallback** (11.3 minutes
  for the local happy path on this Mac; 8.5 minutes for the Aevum happy path, invoice #6). It also completed the injection scenario (no unauthorized payment; the contract
  separately reverted a harness redirect) and the excursion scenario (contract routed authentic adverse evidence to
  human review, no automatic payment), one run each. This validates the revised configuration, not reliability. All traces, failures included, are in
  docs/eval-traces/.
- Post-quantum coverage is evidence integrity only; wallets and on-chain checks remain ECDSA. No external audit.

## Business

Fee per resolved invoice or per evidence purchase, paid by buyers of temperature-sensitive goods on
payment-on-evidence terms. Reusable module: `packages/proofpay-core` (ABI, EIP-712 types, schemas, reader, PQ verify).
