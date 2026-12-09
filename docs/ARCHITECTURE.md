# Architecture

PactoraPay is a modular application, not a set of microservices. Financial truth lives in one
non-upgradeable contract; the application journals every side effect and can always rebuild its view
from chain data.

```mermaid
flowchart LR
  subgraph Browser
    UI[Buyer / Reviewer UI<br/>React + wagmi]
  end
  subgraph App["App process (Node)"]
    API[Fastify API<br/>wallet-challenge sessions, SSE]
    RUN[AgentRunner<br/>DB lease per invoice]
    G[LangGraph workflow<br/>observe → decide → act<br/>review interrupt]
    M{{AgentModel<br/>Claude tool use · rule-based fallback}}
    T[Guarded AgentToolbox<br/>schema + state + authority checks]
    GW[JournaledGateway<br/>sign → persist → broadcast → reconcile]
    DB[(SQLite WAL<br/>journal · quotes · reports · activity · leases)]
    CP[(SQLite checkpoints<br/>LangGraph SqliteSaver)]
  end
  subgraph Provider["DEMO provider (Node)"]
    P[GET /quote · GET /report<br/>EIP-712 signer]
    PDB[(SQLite)]
  end
  subgraph Chain["Aevum testnet / local Anvil"]
    E[ProofPayEscrow]
    TK[tUSD8 / MOCK]
  end
  UI -- on-chain txs via wallet --> E
  UI -- REST + SSE --> API
  API --> RUN --> G
  G --> M
  G --> T
  T --> GW --> E
  T -- allowlisted origin, no redirects --> P
  P -- reads payment at confirmed block --> E
  GW --- DB
  G --- CP
  P --- PDB
  E <--> TK
```

## Layers and boundaries

| Layer | Path | Responsibility | Depends on |
|-------|------|----------------|-----------|
| Contracts | `contracts/src` | Invoice state machine, grants, quote/report verification, accounting | OpenZeppelin |
| Core package | `packages/proofpay-core` | Canonical ABI (generated), EIP-712 types, zod wire schemas, reader | viem, zod |
| Domain | `src/domain` | Plain types, interfaces (`EvidenceProvider`, `PaymentGateway`, `OperationRepository`, `AgentModel`, `WorkflowCheckpointStore`), situation rules | core |
| Application | `src/application` | Guarded tools, runner, DEMO attack harness, composition root | domain interfaces |
| Adapters | `src/adapters` | viem gateway, SQLite repos, HTTP provider client, Claude / rule-based models | external SDKs |
| Agent | `agent/graph.ts` | LangGraph graph; no SDK objects leak into domain types | application |
| Services | `services/app`, `services/provider` | HTTP entry points | everything above |
| UI | `app/` | One invoice screen | core, wagmi |

Dependency inversion: application code only sees the domain interfaces. Adapters obey shared behavior:
every gateway method is idempotent on `opKey`; every provider retrieval is idempotent on `requestId`.

## Key flows

**Purchase (pay-then-fetch, not x402).** `get_quote` → provider signs `EvidenceQuote` (binds invoice, agent,
grant version, price, request ID, expiry) → `purchase_evidence` simulates, signs the tx locally, **persists hash +
nonce + raw tx**, then broadcasts → contract pays only `invoice.provider` from the evidence budget →
`fetch_report` signs a challenge (request ID, audience, expiry, nonce) → provider checks payment at a confirmed
block and the `EvidencePurchased` log → returns signed `TemperatureReport` → `submit_evidence` → contract
classifies: release, or review with reason bits.

**Human review.** Contract enters `ReviewRequired`; the graph pauses at `interrupt()`; the reviewer decides
on-chain from the UI; resume re-reads chain state and current authority before any action.

**Recovery.** On start, every `planned/submitted/unknown` journal entry is reconciled (receipt → confirmed/failed;
in mempool → wait; missing with unused nonce → rebroadcast identical raw tx; nonce consumed → check domain effect
on-chain). Runs then resume from their checkpoint. The agent's next action is derived from chain logs plus the
journal, so a lost checkpoint or database cannot cause a second purchase for an already-paid request.

## Single sources of truth

- Financial state: `ProofPayEscrow` storage.
- ABI and bytecode: generated from Foundry output (`npm run abi`; CI fails on drift).
- EIP-712 type strings: `ProofPayTypes.sol`, mirrored in `packages/proofpay-core/src/eip712.ts`, asserted equal in tests.
- Operation status: `operations` table (journal). LangGraph checkpoints are orchestration state only.

## Why these choices

See [adr/README.md](adr/README.md). Multi-instance scaling path: PostgreSQL for the journal plus the official
Postgres checkpointer; leases already use the database. This seam is documented but **not** implemented or tested.
