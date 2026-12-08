# Operations and recovery guide

## Local stack

| Goal | Command |
|------|---------|
| Start or **resume** (keeps chain state, journal, checkpoints) | `npm run local:up` |
| **Reset** everything (new local accounts, new deployment) | `npm run local:up -- --reset` |
| Without UI | `npm run local:up -- --no-ui` |
| Headless scenarios | `npm run demo` or `npm run demo -- good restart` |
| Docker (resume / reset) | `docker compose up --build` / `docker compose down -v` |

Runtime data lives in `data/runtime/` (git-ignored): `anvil-state.json`, `local.json` (local-only generated keys,
mode 0600), `local-mnemonic.txt`, `app.db`, `checkpoints.db`, `provider.db`. Never place it on network storage
(SQLite WAL).

## Confirmation policy

- Local: 1 confirmation (Anvil automine).
- Aevum: `CONFIRMATIONS` sequencer confirmations (default 2, ~2 s at the measured ~1 s block time).
- Measured 2026-11-19: the `finalized` tag trailed `latest` by ~4,400 blocks (~74 min). Waiting for L1 finality per
  payment is impractical for the demo, so the UI shows "sequencer-confirmed, L1 finality pending" until the op's
  block is ≤ `finalized`. A reorg before finality is handled by reconciliation (below).
- The provider releases a report only if the purchase is visible at `head − (CONFIRMATIONS − 1)` and the
  `EvidencePurchased` log and receipt agree.

## Operation states

`planned` → `submitted` (hash, nonce and raw signed tx persisted **before** broadcast) → `confirmed` | `failed` |
`unknown`. A timeout is `unknown`, never `failed`. The agent is never offered a new purchase while any purchase op is
`planned/submitted/unknown`, or while chain logs show a paid, unsubmitted report.

## Recovery procedure (automatic on app start)

1. For each open op: receipt present → confirmed/failed (decoded revert reason) after N confirmations.
2. In mempool → keep waiting.
3. Not found, nonce unused → rebroadcast the identical raw tx (same hash).
4. Not found, nonce consumed → if the intended effect is visible on-chain (e.g. `getPurchase(requestId)`), mark
   confirmed (replacement); else mark failed (`Dropped`).
5. Confirmed op whose block hash is no longer canonical (reorg) → back to `unknown` and re-run steps 1–4. Recovery
   rechecks every **confirmed op above the `finalized` block (and always the last 64 blocks)**, at startup and every
   `REORG_CHECK_MS` (60 s) while running, and logs `recovery.reorg` when a confirmation had to be re-established.
6. Resume runs that were `queued/running` from their LangGraph checkpoint (thread ID `pp:<chain>:<escrow>:<invoice>:<ts>`).

Tested: crash after confirmation before persistence (demo `restart`), crash before broadcast, timeout, dropped tx,
nonce replacement, simulated reorg (`evm_snapshot`/`evm_revert`). See `test/integration.test.ts`.

## Concurrency

- One active workflow per invoice: `leases` table (`invoice:<chain>:<escrow>:<id>`), 2-minute TTL **renewed every
  30 s while the run is active**. If renewal fails (another worker took over), the workflow takes no further action
  (checked before every tool call) and never releases the other worker's lease.
- Agent waiting room: at most `AGENT_MAX_CONCURRENT` runs at once; others queue FIFO.
- One signing wallet → `NonceAllocator` serializes nonce assignment across invoices and accounts for journaled
  pending nonces.
- One worker process in the MVP.

## Backup and restore

```bash
npm run db:backup                     # online, consistent copy via the SQLite backup API → data/backups/
```

Restore: stop the app, copy the backup over `data/runtime/app.db` (delete stale `-wal`/`-shm` files first), start
the app. Startup reconciliation re-derives any operation whose outcome changed after the backup was taken.

## Logs and health

- Structured JSON logs (pino) with redaction of key-like fields; request logs record the **path only** (query strings
  carry report-access signatures); no raw reports, keys or model reasoning.
- `GET /health`, `GET /ready` on app (chain id + escrow code) and provider (chain id, escrow, signer address).
- Activity stream per invoice: `GET /api/invoices/:id/events` (SSE).

## Provider non-delivery

A failed retrieval never triggers repayment. After 3 failed retrievals the agent may escalate with
`requestReview(PROVIDER_NON_DELIVERY)`. The reviewer can later submit the paid report if it arrives, or refund.
