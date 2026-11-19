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

Open / user-dependent:

1. **Approval needed:** Aevum deployment (spends tQDAY) and testnet E2E (spends test tUSD8 + tQDAY).
2. **Approval needed:** Claude agent evaluation run (spends Anthropic API credit).
3. Docker compose run not yet verified (no Docker daemon during development).
4. Public GitHub repository: prepared locally; creating/pushing requires approval.
5. Recheck organizer dates and rules before submission (deadline Dec 11 08:00 UTC = 02:00 Chicago).

## Milestones

| Target | Date | Status |
|--------|------|--------|
| Working Aevum MVP | Dec 4 | Local MVP done; testnet pending approval |
| Polish & rehearsal | Dec 5–9 | — |
| Internal submission | Dec 10 | — |
| Official deadline | Dec 11 02:00 CT / 08:00 UTC | — |
| Finalist live demo | Dec 15 00:00 CT / 06:00 UTC | — |
