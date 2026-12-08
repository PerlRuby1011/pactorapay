# Architecture decision records

Short records of material choices. Status `Accepted` unless noted. Date format YYYY-MM-DD.

## ADR-001 Single non-upgradeable escrow contract (2026-11-18)
One `ProofPayEscrow` holding invoice state, grants, purchases and reports, with pure helper libraries
(`ProofPayTypes`, `EvidenceRules`). No proxy, no delegatecall, no admin sweep. A new version is a new
deployment that serves new invoices; existing invoices keep their rules. Splitting grants into a separate
contract would add a cross-contract authorization path without simplifying anything.

## ADR-002 Own contract-enforced agent grants instead of native session keys (2026-11-18)
QDay describes session keys as live but publishes no module address, bundler endpoint or EntryPoint
(see PLATFORM_NOTES). The core uses an EOA agent plus a per-invoice on-chain grant (actions, expiry,
per-purchase cap, total cap, version). A native AA adapter may be added later behind `PaymentGateway`
only when documented endpoints work. We never call our grant a QDay session key.

## ADR-003 Provider-signed EIP-712 quotes bound to grant version (2026-11-18)
The agent never chooses payee or price. The quote is signed by the invoice's fixed provider signer and
binds `agent` and `grantVersion`, so revoking and regranting invalidates outstanding quotes.

## ADR-004 Shanghai EVM target (2026-11-18)
Aevum rejects TSTORE/MCOPY/BLOBHASH (verified). Compile with `evm_version = "shanghai"`, solc pinned,
OpenZeppelin storage-based `ReentrancyGuard`. OpenZeppelin pinned to v5.4.0 because v5.6.1 `Bytes.sol` emits `mcopy` and fails to compile for Shanghai.

## ADR-005 Pay-then-fetch, not x402 (2026-11-18)
No x402 facilitator endpoint is published. The DEMO provider verifies the on-chain `EvidencePurchased`
event and then serves the report to a challenge-authenticated buyer/agent. Labelled pay-then-fetch.

## ADR-006 SQLite via better-sqlite3 for both app data and LangGraph checkpoints (2026-11-18)
`@langchain/langgraph-checkpoint-sqlite` (official, maintained) uses `better-sqlite3` ^12. We use the same
driver for our journal/projection tables in a separate database file, WAL mode, foreign keys, busy timeout,
forward-only migrations. One worker; PostgreSQL + Postgres checkpointer is the multi-instance path.

## ADR-007 LangGraph is orchestration only (2026-11-18)
Graph nodes call guarded application tools. Financial truth is the contract; operation truth is the
journal. A missing checkpoint never causes a new purchase: the reconciler checks the chain first.

## ADR-008 npm workspaces, no extra infrastructure (2026-11-18)
pnpm is not installed on the dev machine; npm workspaces suffice. No Redis, broker, vector DB or Kubernetes.

## ADR-009 Canonical ABI and schemas in `packages/proofpay-core` (2026-11-18)
ABI is generated from Foundry output by `npm run abi` and committed; EIP-712 type definitions and zod
report/quote schemas live only there. Contract tests and TS tests both check the same typehash strings.

## ADR-010 Free-first, provider-neutral AI (2026-12-06)
The default agent mode is `auto`: a free local model served by any OpenAI-compatible chat-completions endpoint
with tool calling (Ollama, llama.cpp, LM Studio, vLLM, …), via a plain-`fetch` adapter with no vendor SDK. If no
such model is available, the labelled rule-based fallback runs and the UI/logs say why. Claude remains an optional,
explicitly configured adapter (`AGENT_MODE=claude`). All adapters share one prompt and one tool list generated from
the runtime zod schemas (`src/application/agentPrompt.ts`), so authority checks are identical regardless of model.
An LLM endpoint error mid-run stops the run safely; it never silently switches to the fallback.

## ADR-011 Post-quantum report attestation without a contract change (2026-12-08)
The DEMO provider additionally signs each report with ML-DSA-65 (NIST FIPS 204) using `@noble/post-quantum` 0.7.1
(MIT). The report `nonce` is set to keccak256 of that signature, so the ECDSA-signed report submitted on-chain commits
to the post-quantum signature (and the contract already records each nonce). Clients pin the provider's ML-DSA public
key id (`PROVIDER_PQ_PUBLIC_KEY_ID`); with policy `required` a report without a valid attestation is refused before
submission. Chosen because the escrow was already deployed and on-chain ML-DSA verification is not available/affordable
without a verified chain precompile. Scope is evidence integrity only; wallets, transactions and the contract's own
signature checks remain ECDSA.
