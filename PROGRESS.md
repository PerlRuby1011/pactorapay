# Progress log

Time zone America/Chicago. Commit history carries genuine timestamps; nothing has been rewritten.

## 2026-11-18 — Day 1 (core build)

Done and verified locally:

- Read-only Aevum verification: chain id 44005, tUSD8 (6 decimals, upgradeable proxy), Shanghai yes / Cancun no,
  `finalized` lag ~74 min at ~1 s blocks. Recorded in `docs/PLATFORM_NOTES.md`.
- Design docs: state table, threat model, ADRs, security triage, operations, demo script, agent eval plan, roadmap.
- `ProofPayEscrow` + libraries; 36 Foundry tests (unit, fuzz, invariants, hostile tokens) pass.
- Core package (generated ABI/bytecode with drift check), DEMO provider, journaled gateway with reconciliation,
  guarded tools, LangGraph workflow with SQLite checkpoints and review interrupt, Claude + rule-based models,
  app API with wallet-challenge sessions and SSE, React UI.
- 29 Vitest tests (unit + Anvil fault/integration) pass. ESLint, Prettier, tsc, secret scan clean. Slither: 11
  low/medium/informational results triaged, none high.
- Headless demo: 6/6 scenarios pass on local Anvil with the labelled rule-based fallback.
- UI exercised in a browser: create → fund → grant → run agent → review evidence → reviewer refund.

Open / user-dependent (as of 2026-11-18; status updated 2026-12-08):

1. ~~Aevum deployment and testnet E2E~~ — done 2026-12-08 (deployed, verified, scenarios 1–5).
2. Claude agent evaluation run — not run (no API key); the free local-model adapter was added instead (Claude stays optional).
3. Docker compose run — not verified (left explicitly unverified). The native setup passed a clean-clone check on 2026-12-08 (README, Quick start).
4. ~~Public GitHub repository~~ — done 2026-12-08: https://github.com/PerlRuby1011/pactorapay
5. ~~Recheck organizer dates and rules~~ — rechecked 2026-12-08 on DoraHacks and the starter kit (deadline unchanged; demo video required).

## 2026-12-06 → 12-08 — Free-first AI, testnet funding, Aevum deployment

- Provider-neutral OpenAI-compatible adapter (free local models by default, Claude optional, labelled no-AI
  fallback); 41 TypeScript tests pass. Real local-model runs (llama3.2:3b, CPU-only, 8 GB RAM) chose tools
  correctly but timed out under memory pressure. The 2026-12-08 run with longer timeouts paid once correctly, then
  repeated `fetch_report` until its step limit and never submitted: **FAIL**, trace kept in `docs/eval-traces/`.
  Diagnosis: suspected context truncation plus an unclear refusal message; interface fixed in `127b6ca`. One
  qwen3:4b run on that code then failed on its first call (its reasoning used the whole 512-token output limit; no
  tool chosen, no payment). With a 2,048-token output limit qwen3:4b then hit a 300-second timeout observed in our Node/fetch setup (fixed:
  `node:http` client, `34dc6b1`), and on the next run **passed** the happy path locally: 4 model calls, 11.3 min,
  invoice Released, 1 evidence payment. It then passed the injection (no unauthorized payment) and excursion (routed to
  human review, no automatic payment) scenarios locally, one run each, and the happy path **on Aevum** (invoice #6,
  Released, 4 model calls, 8.5 min, one purchase). Traces in `docs/eval-traces/`. Features frozen after this.
- Dedicated testnet keys generated into git-ignored `.env.aevum`; funded via the QDay Discord `/faucet`
  (1 tQDAY + 5 tUSD8); the web faucet rejected addresses without mainnet funds (asked organizers on DoraHacks).
- `ProofPayEscrow` deployed to Aevum: `0x9167f6ff969c79512ba683d46c7944f5c74f32f4` (block 5166477); 10/10 on-chain
  verification checks pass.
- Scenarios 1–4 on Aevum (2026-12-08): happy path Released; injection harness reverted `QuoteInvalid(2)` and the
  invoice settled normally; revoke → `Unauthorized`; excursion → review → reviewer refund. Links in README.

- Post-quantum: ML-DSA-65 report attestation (no contract change); invoice #5 on Aevum released with a verified
  attestation and an independently verified on-chain commitment.
- Found and fixed: Aevum RPC caps `eth_getLogs` at 1,000 blocks; all log reads are now chunked (+ test).

## Milestones

| Target | Date | Status |
|--------|------|--------|
| Working Aevum MVP | Dec 4 | Done Dec 8 (deployed + scenarios 1–4 on testnet) |
| Polish & rehearsal | Dec 5–9 | — |
| Internal submission | Dec 10 | — |
| Official deadline | Dec 11 02:00 CT / 08:00 UTC | — |
| Finalist live demo | Dec 15 00:00 CT / 06:00 UTC | — |
