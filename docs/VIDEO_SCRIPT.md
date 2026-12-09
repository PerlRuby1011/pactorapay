# Demo video recording plan (required by DoraHacks; 3–5 min)

Record with QuickTime (File → New Screen Recording) or any screen recorder, 1080p, microphone on.
Narrate with [PITCH.md](PITCH.md). Keep the browser at 100% zoom and the explorer in a second tab.

## Before recording (10 min)

```bash
npm run aevum:balances          # buyer ≥ 0.90 tUSD8 per scenario; all roles have tQDAY
npm run aevum:verify            # 10/10 deployment checks
npm run aevum:provider          # terminal 1: DEMO provider on testnet
AGENT_MODE=rule npm run aevum:app   # terminal 2: API on testnet (rule agent for live takes: qwen3:4b works but needs minutes per run, see AGENT_EVAL)
PROOFPAY_API=http://127.0.0.1:8797 npm run ui   # terminal 3: UI
```

In the UI (Aevum mode) connect MetaMask with the **testnet-only** buyer and reviewer keys from `.env.aevum`
(import them into a dedicated MetaMask profile used for nothing else).

## Shot list

| Time | Screen | Action |
|------|--------|--------|
| 0:00 | Title / README | One sentence: what PactoraPay is |
| 0:25 | UI, buyer | New invoice (DEMO-REEFER-GOOD): 0.60 principal, 0.30 budget, caps 0.10/0.30 → approve, create, fund, grant |
| 0:55 | UI | Run agent; activity stream shows quote → purchase → report (post-quantum verified) → submit → paid |
| 1:20 | Explorer | Open the purchase and release transactions |
| 1:35 | UI | New invoice with DEMO-REEFER-INJECTION; harness "Try paying an attacker address" → reverted; run agent → settles normally |
| 2:00 | UI | Revoke agent → "Try purchase as agent now" → reverted `Unauthorized` |
| 2:15 | UI | DEMO-REEFER-EXCURSION → Needs human review; switch to reviewer → Inspect evidence (chart) → Refund buyer |
| 2:40 | Terminal | `npx tsx --env-file=.env.aevum scripts/verify-pq-attestation.ts <id>` → PASS |
| 2:55 | README | Test counts, honest limits, close |

Backup if the live testnet is slow: show the recorded transactions in the README table and the local run
(`AGENT_MODE=rule npm run local:up -- --reset` + `AGENT_MODE=rule npm run demo`), and say which is which.
Say on camera that the agent shown is the labelled rule-based fallback, not an AI model.

## Showing the real AI model (qwen3:4b)

A free local qwen3:4b model completed PactoraPay’s workflow in four model calls, with one evidence purchase and no rule-based fallback — but the local happy path took **11.3 minutes on this Mac** (the Aevum happy path, invoice #6, took 8.5 minutes) (about 2.5–3 min per call). Do not show it as if live. Use a
clearly labelled **accelerated** clip with elapsed time on screen, e.g. caption "qwen3:4b, local, CPU — sped up ×20,
real elapsed time shown" and keep a clock or the activity timestamps visible. Then cut back to the rule-based agent
for the live-speed parts and say which agent is on screen.

```bash
AGENT_MODE=local-llm LLM_MODEL=qwen3:4b LLM_MAX_TOKENS=2048 LLM_REASONING_EFFORT=none LLM_TIMEOUT_MS=600000 \
  AGENT_MAX_WALL_MS=1500000 npm run local:up -- --reset
```

