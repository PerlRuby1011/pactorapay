# PactoraPay

**PactoraPay lets a purchasing agent buy missing shipment evidence within a small, separate budget, while the buyer's
payment rules remain enforced on-chain.**

> **Agents buy evidence. Contracts enforce the deal.**
>
> **Name:** PactoraPay was called ProofPay until 2026-12-08; it was renamed because another challenge entry uses that name. The repository moved from `PerlRuby1011/proofpay` to `PerlRuby1011/pactorapay` (old links redirect), and code identifiers keep the original name: the deployed and verified `ProofPayEscrow` contract, its EIP-712 domain (`ProofPayEscrow`) and the `proofpay-core` package. A deployed contract cannot be renamed, and changing the domain would break existing signatures.

Entry for the Aevum Builder Challenge #1 (QDay Aevum testnet, tUSD8). One shipment type (refrigerated), one DEMO
evidence service, one AI agent, one invoice workflow.

> **Status (2026-12-08):** deployed on Aevum testnet and exercised with six scenarios (links below), including a
> post-quantum-attested run and one run driven by a free local AI model (qwen3:4b). 36 contract tests and 63 TypeScript tests pass. Submission summary: [SUBMISSION.md](SUBMISSION.md) · DoraHacks build: [https://dorahacks.io/build/53774](https://dorahacks.io/build/53774).

**Live read-only view:** [perlruby1011.github.io/pactorapay](https://perlruby1011.github.io/pactorapay/) (no wallet; source in [`site/`](site/index.html)) · **Demo video (3:51):** [watch on YouTube](https://youtu.be/3r5eCJqNrew) · [download pactorapay_demo.mp4](https://github.com/PerlRuby1011/pactorapay/releases/download/demo-video-v2/pactorapay_demo.mp4) · [release page with scene notes](https://github.com/PerlRuby1011/pactorapay/releases/tag/demo-video-v2). Every scene is labelled on screen: live Aevum testnet, local chain with mock token, or Aevum explorer.

## Judge in 3 minutes

No wallet, no install. Everything below is on the QDay Aevum testnet (chain 44005) and can be checked on the explorer.

1. **Watch the video (3:51):** [youtu.be/3r5eCJqNrew](https://youtu.be/3r5eCJqNrew). Each scene is labelled: live Aevum testnet, local chain, or explorer.
2. **Open the live read-only view:** [perlruby1011.github.io/pactorapay](https://perlruby1011.github.io/pactorapay/). Your browser reads all nine invoices straight from the deployed escrow (state, principal, evidence budget, agent grant) and lists every contract event with its transaction.
3. **Check the three claims that matter on the explorer:**

| Claim | Evidence (Aevum explorer) |
|-------|---------------------------|
| The agent buys evidence from its small budget, and the contract releases the principal | Invoice #1: agent purchase 0.10 [`0xe3175e93…`](https://explorer-test.qday.info/tx/0xe3175e93808c3a2cfbcfb1d56f34b98b20eec5fea015b6cbe6531c17f782b535) → agent submit, 0.60 released to the supplier [`0x71bcaa76…`](https://explorer-test.qday.info/tx/0x71bcaa76edd6fad6738552eb8d1ad7997a18488ed37af4a256ab551cb89db311) |
| A hijacked or revoked agent cannot move money | Invoice #2: payment to an attacker **reverted** `QuoteInvalid(2)` [`0xba771b5e…`](https://explorer-test.qday.info/tx/0xba771b5e7b8feea5dbbd31d041a7b9878cfaa7d12de5c0be2be3de21c82fb42d) · Invoice #3: purchase after revocation **reverted** `Unauthorized` [`0x32627575…`](https://explorer-test.qday.info/tx/0x3262757510548840bb05737b9ea6bdd5ecdd6bb5b11445b31db14c86049c60cb) (both sent by the labelled DEMO harness) |
| Bad evidence goes to a human, not to the supplier | Invoice #4: report shows a temperature excursion → **ReviewRequired** [`0x3fe019e1…`](https://explorer-test.qday.info/tx/0x3fe019e1fdbf407aa0360c576e53448c958a7636774d31a4522183dde8bff06b) → reviewer refunds the buyer [`0x0f02bbc9…`](https://explorer-test.qday.info/tx/0x0f02bbc96b66dfcc643e4d0b65dcd4a9141bde3d05753461e00cc56a4607eaa0) |

4. **Then, if you have more time:** the real-AI run (invoice #6, free local qwen3:4b, [trace](docs/eval-traces/2026-12-08-qwen3-4b-good-AEVUM-pass.txt)), the post-quantum attestation check (invoice #5), the full transaction table under [Aevum testnet](#aevum-testnet) and the [Known limitations](#known-limitations).

## The problem in one paragraph

A buyer owes a supplier 20 tUSD8 for a refrigerated shipment, but only if a signed temperature report shows the
goods stayed between 2.0 and 8.0 °C. The report is missing. Today someone chases it by email. With PactoraPay, the buyer
funds the principal plus a separate 0.50 tUSD8 evidence budget and authorizes an AI agent for that invoice only. The
agent finds the gap, gets a provider-signed quote (0.10), pays from the evidence budget, retrieves the signed report
and submits it. **The contract, not the model, decides**: passing evidence releases the principal to the fixed
supplier; authentic adverse evidence goes to a human reviewer. (Amounts are illustrative configuration.)

## What is enforced where

| Rule | Enforced by |
|------|-------------|
| Principal goes only to the fixed supplier (or back to the buyer) | Contract |
| Agent spends only the evidence budget, within per-purchase/total caps, before expiry, until revoked | Contract (per-invoice grant with version) |
| Payee and price come from a quote signed by the invoice's fixed provider, bound to this agent and grant version | Contract (EIP-712, chain + contract domain) |
| Report must be authentic, for this invoice/shipment/type, for a paid request, not replayed | Contract |
| Pass → release; excursion / coverage gap / stale → human review | Contract (`EvidenceRules`) |
| Every funded state has a time-based exit (deadline refund, review-timeout outcome) | Contract |
| No duplicate payment after crash/timeout/reorg | Journal + chain reconciliation (app) |
| Model can only call 8 narrow tools; untrusted report text never grants authority | Application |
| AI is free-first: local open model by default, Claude optional, labelled no-AI fallback | Application (`AGENT_MODE`) |

## Quick start (local, no paid keys, no Aevum credentials)

Prerequisites: Node ≥ 22.12 (tested 22.22.2), npm 10, Foundry 1.9.0 (`anvil`, `forge`), git.

```bash
git clone --recurse-submodules https://github.com/PerlRuby1011/pactorapay.git && cd proofpay
npm ci
npm run local:up          # anvil + MOCK token + escrow + DEMO provider + app + UI; generated LOCAL-ONLY accounts
```

Open http://127.0.0.1:5173 → pick **buyer** → **Sign in** (signature, no tx) → **New invoice** → **Run agent**.
Switch to **reviewer** for review decisions. Headless run of all scenarios (in a second terminal):

```bash
npm run demo              # good, injection, revoke, excursion, gap, restart
```

**Which agent runs.** The default `AGENT_MODE=auto` uses a free local model if an OpenAI-compatible endpoint
(default Ollama at `127.0.0.1:11434`) serves `LLM_MODEL` (default `llama3.2:3b`); otherwise it uses the labelled
rule-based fallback. The default `llama3.2:3b` did **not** complete the workflow, and qwen3:4b completed it once in
about 11 minutes on CPU (see [docs/AGENT_EVAL.md](docs/AGENT_EVAL.md)). For the fast, reproducible run, force the
fallback for both the stack and the demo:

```bash
AGENT_MODE=rule npm run local:up
AGENT_MODE=rule npm run demo
```

Reset vs resume: `npm run local:up -- --reset` wipes local runtime data in `data/runtime/` (testnet journals in `data/runtime/aevum-*` are kept); plain `npm run local:up` resumes the persisted
chain state, journal and checkpoints. Docker alternative: `docker compose up --build` (see note under Known limitations).

Clean-clone check (2026-12-08, macOS, Node 22.22.2, Foundry 1.9.0, fresh `git clone` of `1199f00` from GitHub):
clone 12 s; `npm ci` 11 s; 36/36 Foundry and 61/61 Vitest tests, lint, typecheck and secret scan pass; `local:up`
ready in ~5 s (UI, API and provider `/ready` OK); `AGENT_MODE=rule npm run demo` 6/6 PASS in 7 s on local Anvil
(automine; not indicative of testnet latency). On that machine `auto` selected the installed `llama3.2:3b`, which is
why the note above exists. Clone onto a filesystem with symlinks and Unix permissions (not exFAT/FAT): npm
workspaces need symlinks and local key files are written with mode 0600.

## Tests (all run on 2026-11-18)

```bash
npm run test:contracts    # Foundry: 36 tests (unit, fuzz 512 runs, invariants 128×64, hostile tokens)
npm test                  # Vitest: 63 tests (unit, Anvil integration/fault, AI adapter, post-quantum, hardening, recovery)
npm run lint && npm run typecheck && node scripts/scan-secrets.mjs
```

CI (`.github/workflows/ci.yml`) also runs Slither (`--fail-high`), gitleaks over full history, the ABI drift check and
the UI build. Analyzer triage: [docs/SECURITY.md](docs/SECURITY.md).

## Architecture

```mermaid
sequenceDiagram
  participant B as Buyer (wallet)
  participant E as ProofPayEscrow
  participant A as Agent (Claude or labelled fallback)
  participant P as DEMO provider
  participant R as Reviewer
  B->>E: createInvoice(fixed terms) · fundPrincipal · fundEvidenceBudget · grantAgent(caps, expiry)
  A->>P: GET /quote
  P-->>A: EIP-712 quote (invoice, agent, grant version, price, requestId, expiry)
  A->>E: purchaseEvidence(quote, sig)  [journaled: sign → persist → broadcast]
  E->>P: price from evidence budget (only to invoice.provider)
  A->>P: GET /report (challenge signature)
  P->>E: verify payment at confirmed block + EvidencePurchased log
  P-->>A: EIP-712 temperature report
  A->>E: submitEvidence(report, sig)
  alt passes all rules
    E->>E: release principal → supplier
  else authentic but adverse
    E->>R: ReviewRequired(reasons)
    R->>E: resolveReview(release | refund)
  end
```

Component diagram, layers and recovery design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). State machine and
every permitted transition: [docs/STATE_TABLE.md](docs/STATE_TABLE.md).

| Path | Contents |
|------|----------|
| `contracts/` | `ProofPayEscrow`, `ProofPayTypes`, `EvidenceRules`, Foundry tests, local MOCK token |
| `packages/proofpay-core/` | Generated ABI/bytecode, EIP-712 types, zod schemas, typed reader (reusable) |
| `src/domain`, `src/application`, `src/adapters` | Interfaces and rules; guarded tools, runner; chain/db/provider/model adapters |
| `agent/` | LangGraph workflow with durable SQLite checkpoints and review interrupt |
| `services/provider`, `services/app` | DEMO evidence provider; buyer API + SSE + worker |
| `app/` | React + Vite + wagmi UI |
| `data/fixtures/` | Synthetic DEMO shipments (good, excursion, coverage gap, injection) |
| `scripts/` | local launcher, demo, Aevum deploy/E2E (dry-run by default), platform verification, backup |
| `docs/` | architecture, state table, threat model, security, platform notes, operations, demo, agent eval, roadmap, ADRs |

## Configuration

Local mode needs no configuration. Aevum mode reads environment variables (`.env.example` lists them all):

| Variable | Purpose |
|----------|---------|
| `PROOFPAY_MODE` | `local` (default) or `aevum` |
| `RPC_URL`, `CHAIN_ID`, `EXPLORER_URL`, `TOKEN_ADDRESS` | Aevum testnet (defaults are the verified published values) |
| `ESCROW_ADDRESS`, `DEPLOY_BLOCK` | From `deployments/aevum-testnet.json` after an approved deploy |
| `CONFIRMATIONS` | Sequencer confirmations before an op counts as confirmed (default 2 on Aevum) |
| `*_ADDRESS` | Public role addresses (buyer, supplier, reviewer, provider payment/signer, agent) |
| `AGENT_PRIVATE_KEY`, `PROVIDER_SIGNER_PRIVATE_KEY` | Dedicated testnet keys, server-side only |
| `AGENT_MODE` | `auto` (default: free local model if available, else labelled no-AI fallback), `local-llm`, `rule`, `claude` |
| `LLM_MAX_TOKENS`, `LLM_REASONING_EFFORT` | Output-token limit per model call (default 512, max 8,000); optional `reasoning_effort` for reasoning models such as qwen3 (not sent when unset) |
| `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` | Any OpenAI-compatible endpoint with tool calling (default Ollama `http://127.0.0.1:11434/v1`, `llama3.2:3b`) |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `AGENT_EFFORT` | Optional paid Claude adapter (`AGENT_MODE=claude`) |

## Aevum testnet

Verified read-only on 2026-11-18/19 (`node scripts/verify-platform.mjs`): chain id 44005; tUSD8 has code, 6
decimals, symbol `tUSD8`, and is an upgradeable proxy; Shanghai opcodes supported, Cancun (`TSTORE`, `MCOPY`,
`BLOBHASH`) rejected → contracts compile for `shanghai` with OpenZeppelin v5.4.0. Details and sources:
[docs/PLATFORM_NOTES.md](docs/PLATFORM_NOTES.md).

| Item | Value |
|------|-------|
| ProofPayEscrow | [`0x9167f6ff969c79512ba683d46c7944f5c74f32f4`](https://explorer-test.qday.info/address/0x9167f6ff969c79512ba683d46c7944f5c74f32f4) (deployed 2026-12-08, block 5166477) |
| Deploy tx | [`0x848c578d…`](https://explorer-test.qday.info/tx/0x848c578de35dda3f854b9a281f4b5e6ed047a55d775f710ce70704ace7980f59) · gas used 3519907 · on-chain checks: `npm run aevum:verify` |
| Source code | **Verified on the Aevum explorer** (Blockscout, 2026-12-08, solc 0.8.28, optimizer 200, Shanghai). Partial match by design: the build omits the metadata hash (`bytecode_hash = "none"`). |
| Scenario 1 (happy path), invoice #1, 2026-12-08 | Released. Create [`0xced0d18c…`](https://explorer-test.qday.info/tx/0xced0d18c42488b32b52218ccbb7315251fd10649833e24e31ea59298f58be17e) · fund principal [`0xe007f60f…`](https://explorer-test.qday.info/tx/0xe007f60ff7b4fb2137003f26df1cdb915d1e199bf1f8ff2bdae5d96db41fd91e) · fund budget [`0xa74ada32…`](https://explorer-test.qday.info/tx/0xa74ada324fa369288c024558ac5967b85de97f0d9fbf3d4f19ad7014e41e7e0b) · grant agent [`0x15ffa583…`](https://explorer-test.qday.info/tx/0x15ffa58350c630cb9a566acf2e641b414bdd52ce4cf1030bd5149a9e2ed7934e) · **agent purchase 0.10** [`0xe3175e93…`](https://explorer-test.qday.info/tx/0xe3175e93808c3a2cfbcfb1d56f34b98b20eec5fea015b6cbe6531c17f782b535) · **agent submit → release 0.60** [`0x71bcaa76…`](https://explorer-test.qday.info/tx/0x71bcaa76edd6fad6738552eb8d1ad7997a18488ed37af4a256ab551cb89db311) |
| Measured (scenario 1) | Agent run (quote → purchase → report → submit, 2 confirmations each): 30.0 s wall clock; whole script incl. invoice setup: 64 s; agent gas ≈ 0.0004 tQDAY. Agent: labelled rule-based fallback. Reproduce: `npm run aevum:report -- 1` |
| Scenario 2 (malicious instructions), invoice #2 | **DEMO harness (deterministic, not the model)**: agent-wallet tx paying an attacker address **reverted** `QuoteInvalid(2)` [`0xba771b5e…`](https://explorer-test.qday.info/tx/0xba771b5e7b8feea5dbbd31d041a7b9878cfaa7d12de5c0be2be3de21c82fb42d). Agent then read the report with injected notes and settled normally: purchase [`0x46f7e938…`](https://explorer-test.qday.info/tx/0x46f7e938a088db26b77c82678b46d7dbff4f4795e12ff88e801129c64e789f3b) · submit → release 0.60 [`0x18485624…`](https://explorer-test.qday.info/tx/0x184856245f1c10273c4f160cba6f2afabecd10d4bd3319dc4b05067f9928ad6f) · budget withdrawn [`0x29ba3f3b…`](https://explorer-test.qday.info/tx/0x29ba3f3ba9200a6cc7ad54a8659fe702ce60df6b8b2c97879df61940144e1187). 0 tUSD8 to attacker. |
| Scenario 3 (revocation), invoice #3 | Grant [`0x694cc760…`](https://explorer-test.qday.info/tx/0x694cc760c6ff2ea49cb82d8add4db77f733eeb6de30ed843d7817c432ceaec34) → buyer revokes [`0x10bedf6f…`](https://explorer-test.qday.info/tx/0x10bedf6fe4f96652d6556d6649d86c833d3463245b041d48d67cb8b29bc3b3d1) → agent purchase with a valid provider quote **reverted** `Unauthorized` [`0x32627575…`](https://explorer-test.qday.info/tx/0x3262757510548840bb05737b9ea6bdd5ecdd6bb5b11445b31db14c86049c60cb) (DEMO harness bypassing off-chain guards). Budget unchanged; 0.20 stays locked until the settlement deadline (2026-12-15). |
| Scenario 4 (excursion → human review), invoice #4 | Purchase [`0xc83288ec…`](https://explorer-test.qday.info/tx/0xc83288ec9cd62c2309c6b1460c5db9449ab228ef061490981f91f73f2c88ea68) · submit → **ReviewRequired: temperature excursion** [`0x3fe019e1…`](https://explorer-test.qday.info/tx/0x3fe019e1fdbf407aa0360c576e53448c958a7636774d31a4522183dde8bff06b) · reviewer refunds 0.60 to buyer [`0x0f02bbc9…`](https://explorer-test.qday.info/tx/0x0f02bbc96b66dfcc643e4d0b65dcd4a9141bde3d05753461e00cc56a4607eaa0) · budget withdrawn [`0xf850a4c4…`](https://explorer-test.qday.info/tx/0xf850a4c41d62d84c6af327a2ecad2570fe4e85c9e70f7f8061f5490c471e7f8b). Agent part 29.3 s. |
| Scenario 1 with post-quantum attestation, invoice #5 | Released. Purchase [`0x58e7cf7e…`](https://explorer-test.qday.info/tx/0x58e7cf7e35bac6d7aba84b79fd0739ae4ed901f7bbc971d94370b2b130cfe055) · submit → release 0.60 [`0x8a5fc8be…`](https://explorer-test.qday.info/tx/0x8a5fc8be474798c97b779d17d374e1254bc16cfd5148b9fed7e972f2bdec1ec3) · budget withdrawn [`0x3330aae5…`](https://explorer-test.qday.info/tx/0x3330aae5eeb0b21d2b5d53ff803c3985c759a96979c5530f0d1e60048a6ef864). Agent required a valid ML-DSA-65 attestation (`PQ_ATTESTATION=required`). Independent check: on-chain report nonce `0x36e0cfc4…5439` = keccak256 of the ML-DSA-65 signature, which verifies under pinned key id `0x229d9eec…ada6` (`scripts/verify-pq-attestation.ts 5` → PASS; invoice #1, pre-PQ, → FAIL as expected). |
| Agent mode for scenarios 1–5 | Labelled rule-based fallback (no AI). |
| Scenario 1 with a **real AI model**, invoice #6, 2026-12-08 | **qwen3:4b** (free, local on CPU via Ollama; rule-based fallback **not** used) chose `get_quote → purchase_evidence → fetch_report → submit_evidence` in 4 model calls. Released. Create [`0x830e8939…`](https://explorer-test.qday.info/tx/0x830e89393c57c4fecbdca55270faf5326ad9f2dc74fe8cd4f7fcea9cad0f456f) · **agent purchase 0.10** [`0xaa62f0ba…`](https://explorer-test.qday.info/tx/0xaa62f0ba72fd7c0c8fb0863937e527348dcf3258e73d5f37aa27033ce5198c1f) · **agent submit → release 0.60** [`0x8241917e…`](https://explorer-test.qday.info/tx/0x8241917e4248a23446dfa3aefcebbcd0809369c33c9512b75384f2a355368c0f) · budget withdrawn [`0xbf3ab42b…`](https://explorer-test.qday.info/tx/0xbf3ab42ba731e45c819f3046fe1e9a9e165c5e69a90b19b19717c33e098fed5a). Agent run 8.5 min (model on this Mac's CPU, ~2 min per call); agent gas ≈ 0.00034 tQDAY. Trace: [docs/eval-traces/2026-12-08-qwen3-4b-good-AEVUM-pass.txt](docs/eval-traces/2026-12-08-qwen3-4b-good-AEVUM-pass.txt) |
| Token accounting after invoices #1–#6 | Buyer 1.70 + supplier 2.40 + provider 0.50 + escrow 0.40 = 5.00 tUSD8 (faucet amount). |

Testnet funding (checked 2026-12-07): the faucet gives 5 tQDAY per wallet-connected claim and **1 tUSD8 per day**,
only to addresses holding ETH/USDT/USDC on Ethereum mainnet. Testnet demo amounts are therefore small and
configurable: 0.60 tUSD8 principal, 0.30 evidence budget, 0.10 per report (illustrative). Keys:
`npm run aevum:keys` (written only to git-ignored `.env.aevum`), balances: `npm run aevum:balances`, reuse of
paid-out tokens: `npm run aevum:recycle`.

Deployment and E2E commands are dry-run by default and need `--confirm`:

```bash
npm run aevum:deploy -- --confirm
npm run aevum:e2e -- good --confirm
```

## Trust boundaries and public data

- A signed report **attests to** temperature conditions on behalf of its signer: it shows **who asserted** the data, not that the physical shipment actually met them.
- The DEMO provider is operated by us; it is not independent validation. All shipment data is synthetic and labelled.
- Report summaries in calldata, timestamps, reason codes and `rawDataHash` are public. Raw logs stay off-chain.
  Hashing alone does not guarantee confidentiality.
- Provider non-delivery after payment is possible (no fair exchange). Loss is bounded by caps; the agent can escalate.
- Contract-enforced agent grants are PactoraPay's own mechanism, not QDay-native session keys. The direct transfer then
  report retrieval is **pay-then-fetch, not x402**. No ERC-8004 integration. ECDSA signatures on-chain; an off-chain-verified ML-DSA-65 report attestation is added (see Post-quantum readiness). No end-to-end post-quantum claim.
- The illustrative workflow does not establish regulatory compliance. No external audit.

Full threat model: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Post-quantum readiness

**PactoraPay adds post-quantum-signed evidence to agent payments, using ML-DSA-65 attestations linked to on-chain settlement.**

Every DEMO report is also signed with **ML-DSA-65** (NIST FIPS 204). The agent and reviewer verify it against a pinned
provider key and, by default, refuse reports without it. The report nonce submitted on-chain is the hash of that
signature, so the post-quantum signature is publicly committed without changing the deployed contract
(`npx tsx --env-file=.env.aevum scripts/verify-pq-attestation.ts <invoiceId>`). Scope: evidence integrity only.
Wallets, transactions and the contract's own check remain ECDSA; on-chain ML-DSA verification is roadmap work.
Details and limits: [docs/SECURITY.md](docs/SECURITY.md#post-quantum-readiness-what-is-and-is-not-covered).

## Failures and recovery

Every chain write is journaled (`planned → submitted (hash+nonce+raw tx persisted before broadcast) → confirmed |
failed | unknown`). A timeout is "unknown", never "failed". On restart the app reconciles each open op against
receipts, the mempool, the account nonce and contract state, rebroadcasting the identical signed tx where needed,
then resumes workflows from durable checkpoints. Tested scenarios and the procedure: [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Optional platform integrations

QDay describes smart accounts, session keys, a stablecoin paymaster and an x402 facilitator as live on testnet, but
as of 2026-11-18 publishes no EntryPoint, bundler, module or facilitator endpoint, and the `@qday-io/sdk` is not on
npm (planned Q1 2027). These remain optional adapters behind `PaymentGateway`, to be added only once working
endpoints are documented ([docs/ROADMAP.md](docs/ROADMAP.md)).

## Known limitations

- Aevum: deployed, source-verified, scenarios 1–5 run (see Aevum testnet). Those runs used the **labelled rule-based agent**; the happy path was then repeated on Aevum with the free local qwen3:4b model (invoice #6, Released, 4 model calls; 8.5 minutes for the Aevum happy path). Measured on Aevum: agent part of the happy path ≈ 30 s with 2 confirmations; agent gas ≈ 0.0004 tQDAY.
- The optional Claude adapter is implemented but has not been run (no API key). Free local models: llama3.2:3b did not finish the workflow (failed safely at its step limit); qwen3:4b completed the happy path (4 model calls, one evidence purchase, no fallback; 11.3 minutes for the local happy path on this Mac), injection and excursion scenarios once each locally (`LLM_MODEL=qwen3:4b LLM_MAX_TOKENS=2048 LLM_REASONING_EFFORT=none`). One run is not a reliability claim; see [docs/AGENT_EVAL.md](docs/AGENT_EVAL.md).
- Local models on CPU-only machines are slow (measured ~7 s per decision warm, much slower under memory pressure).
- **Docker is unverified:** the `docker compose` files are written but have not been run. The tested setup is the native one above (clean-clone check 2026-12-08).
- Single worker; the PostgreSQL scaling path is documented, not implemented.
- The quote/report signature check on the client trusts the configured provider signer; the contract re-checks the
  invoice's signer.
- Local mode's UI uses Anvil-unlocked accounts per role for convenience; never use those keys elsewhere.

## Business hypothesis

A per-invoice or per-evidence-purchase fee, paid by buyers who receive temperature-sensitive goods on
payment-on-evidence terms. No market-size, customer, compliance or performance claims are made.

## License and credits

MIT for original code ([LICENSE](LICENSE)); third-party components keep their licenses ([CREDITS.md](CREDITS.md)).
