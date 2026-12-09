# DoraHacks "Submit BUIDL" — paste-ready text

_Copy each block into the matching form field. Every claim below is backed by [SUBMISSION.md](../SUBMISSION.md),
the README's Aevum table, `deployments/aevum-runs.jsonl` and `docs/eval-traces/`. The video is public on YouTube,
with a backup download on the GitHub release. **Submitted on 2026-12-08** as [https://dorahacks.io/build/53774](https://dorahacks.io/build/53774) (Invoice Payments track,
under review). DoraHacks' tag picker allowed one tag, so the build is tagged AI._

---

## BUIDL name

```
PactoraPay
```

## One-line description / tagline

```
An AI purchasing agent buys missing shipment evidence from a small, separate budget, while the buyer's payment rules stay enforced on-chain.
```

## Tags / track

```
AI, Stablecoin, Payments, Post-Quantum
```

Challenge tracks it fits: **Invoice Payments** (main), **Native AI Assistants**, and partly **Confirmation of Payee**
(the agent can pay only the invoice's own provider, at a provider-signed price).

## Links

| Field | Value |
|-------|-------|
| GitHub | https://github.com/PerlRuby1011/pactorapay |
| Demo video | https://youtu.be/3r5eCJqNrew (download and scene notes: https://github.com/PerlRuby1011/pactorapay/releases/tag/demo-video-v2; earlier cut under the old name ProofPay, unlisted: https://youtu.be/SZlDhweQRQU) |
| Contract (Aevum testnet, chain 44005) | https://explorer-test.qday.info/address/0x9167f6ff969c79512ba683d46c7944f5c74f32f4 |

## Description (markdown field)

```markdown
## The problem
A buyer owes a supplier for a refrigerated shipment, but only if a signed temperature report shows the goods stayed
in range. The report is missing, so the invoice stalls while people chase documents. An AI agent could fetch it in
seconds, but an agent with a wallet is a liability: it can be prompt-injected, overspend, or pay the wrong party.

## What PactoraPay does
PactoraPay splits the money from the authority.

- **The principal sits in escrow** and can only go to the fixed supplier, or back to the buyer. The agent cannot touch it.
- **The agent spends only a small, separate evidence budget**, under an on-chain grant that sets the allowed actions,
  a per-purchase cap, a total cap and an expiry. The buyer can revoke it instantly.
- **The agent can only pay the invoice's own provider**, at a price the provider signed (an EIP-712 quote bound to the
  invoice, the agent and the grant version).
- **The contract decides payment, not the model.** An authentic report inside the agreed range releases the
  principal. Authentic but adverse evidence (excursion, coverage gap, stale data) goes to a human reviewer. Every
  funded state has a time-based exit.
- **Post-quantum-signed evidence:** reports carry ML-DSA-65 (FIPS 204) attestations, and the on-chain report nonce
  commits to the signature.

## Proof on QDay Aevum testnet (tUSD8)
Contract `0x9167f6ff969c79512ba683d46c7944f5c74f32f4`, source verified on the explorer. Every transaction link is in
the README.

1. **Happy path (invoice #1):** the agent bought the report for 0.10 tUSD8 and submitted it; 0.60 was released to the supplier.
2. **Malicious instructions (invoice #2):** a labelled attack harness called the escrow with a quote naming an
   attacker as payee. It **reverted on-chain** with `QuoteInvalid(2)`. The agent ignored the injected notes and
   settled normally. 0 tUSD8 reached the attacker.
3. **Revocation (invoice #3):** after the buyer revoked the grant, an agent purchase with a valid quote **reverted** `Unauthorized`.
4. **Excursion leads to review (invoice #4):** the contract flagged a temperature excursion, and the reviewer refunded the buyer.
5. **Post-quantum attestation (invoice #5):** released; an independent verifier confirms the on-chain nonce commits
   to a valid ML-DSA-65 signature.
6. **A real AI model (invoice #6):** a free local qwen3:4b model chose all four steps (4 model calls, no rule-based
   fallback): one 0.10 purchase, then 0.60 released to the supplier.

Scenarios 1–5 used the labelled rule-based agent.

**AI result:** a free local qwen3:4b model completed PactoraPay's workflow in four model calls, with one evidence
purchase and no rule-based fallback. Timings (model on this Mac's CPU): **11.3 minutes for the local happy path**
(local Anvil chain); **8.5 minutes for the Aevum happy path** (agent run, invoice #6). Locally it also passed the prompt-injection and excursion scenarios, one run each.
llama3.2:3b failed safely: it paid once, then looped and never submitted. Every trace is in `docs/eval-traces/`,
the failures included.

## How it's built
- **Contract:** Solidity 0.8.28 / Foundry escrow (non-upgradeable, OpenZeppelin v5) with EIP-712 quotes and reports
  and per-invoice agent grants.
- **Agent and services:** TypeScript with viem. A LangGraph workflow keeps durable SQLite checkpoints and pauses for
  human review. The model gets only 8 narrow tools, and untrusted report text never grants authority.
- **Payments:** a write-ahead transaction journal with crash, timeout, dropped-transaction and reorg reconciliation,
  so there are no duplicate payments.
- **AI adapter:** provider-neutral and free-first. It uses a local open model through any OpenAI-compatible endpoint
  (e.g. Ollama), Claude optionally, and a labelled no-AI fallback.
- **UI:** a React + wagmi interface for buyers and reviewers.
- **Tests:** 36 Foundry tests (unit, fuzz, invariants) and 63 TypeScript tests, including Anvil fault-injection tests.
  Slither found nothing high. CI runs gitleaks and a full-history secret scan.
- **Local run:** `npm ci && npm run local:up` runs everything locally with no paid keys.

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
- Agent grants are PactoraPay's own contract mechanism, not QDay-native session keys. The flow is pay-then-fetch, not x402.
- We operate the DEMO evidence provider. A signed report attests on behalf of its signer; it does not prove the physical shipment.
- Post-quantum coverage is evidence integrity only. Wallets and on-chain checks remain ECDSA. There has been no external audit.
- The AI results are single runs on a CPU. They validate the configuration, not reliability.

## Business
A fee per resolved invoice or per evidence purchase, paid by buyers of temperature-sensitive goods on
payment-on-evidence terms. The reusable module is `packages/proofpay-core` (ABI, EIP-712 types, schemas, reader, PQ verify).

MIT licensed. Solo build.
```

## Submission checklist (done)

- [x] Video recorded and uploaded (GitHub releases `demo-video-v1`, and `demo-video-v2` after the rename to PactoraPay); URL pasted above and in SUBMISSION.md
- [x] Also on YouTube (public): https://youtu.be/3r5eCJqNrew (PactoraPay cut); earlier ProofPay cut, now unlisted: https://youtu.be/SZlDhweQRQU
- [x] Build renamed to PactoraPay on DoraHacks (2026-12-08): name, tagline, repo and video links
- [x] Final commit's CI is green
- [x] Team/contact fields filled in by you (not stored here)
- [x] Submitted: build created, terms accepted and submitted by you on 2026-12-08
