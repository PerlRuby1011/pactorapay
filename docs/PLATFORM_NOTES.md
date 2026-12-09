# Platform notes: QDay Aevum testnet

Three columns of truth are kept apart: **published** (what QDay pages say), **verified** (what we observed
ourselves, with method and date), and **unknown**. Re-verify before submission.

## Published (read 2026-11-18)

| Claim | Source |
|-------|--------|
| Chain ID 44005, gas token tQDAY, tUSD8 ERC-20 with 6 decimals at `0x456569838f1d43009A91ebA4263147Afd7233483` | https://qday.io/builder-challenge |
| RPC `https://rpc-test.qday.info`, explorer `https://explorer-test.qday.info`, faucet `https://faucet.qday.info` | https://wiki.qday.info/Knowledge/technical/developer-guide/getting-started/ |
| "EVM-compatible"; Foundry/Hardhat/viem/wagmi work by changing the RPC | same |
| `@qday-io/sdk`, `@qday-io/cli` not on npm; planned Q1 2027; SDK snippets show the planned API | getting-started, erc-4337-development, ai-agent-development pages |
| Smart accounts, session keys, stablecoin paymaster described as live on testnet; **no EntryPoint, bundler, factory, paymaster or session-key module address published** ("will be published in the docs") | https://wiki.qday.info/Knowledge/technical/developer-guide/erc-4337-development/ |
| x402 facilitator described as live on testnet; **no facilitator URL or endpoint published**; ERC-8004 not mentioned | https://wiki.qday.info/Knowledge/technical/developer-guide/ai-agent-development/ |
| Challenge: build Nov 16 – Dec 11; submissions close **Dec 11 08:00 UTC**; judging Dec 12–14; Demo Day **Dec 15 06:00 UTC**; top 5 give 3–5 min live demos; at least one member attends | https://qday.io/builder-challenge |
| Submission: public GitHub repo; evidence of Aevum integration (e.g. testnet contracts); live deployment (demo, prototype UI or Docker image); docs covering problem, architecture, workflows, technologies. All settlement on Aevum testnet | same |
| Scoring (100): innovation 20, UX/presentation 15, technical/platform integration 15, utility 15, safety/trust/controls 15, demo 10, documentation 10 | same |
| Mainnet: Q1 2027 target (treat as changeable) | erc-4337 / ai-agent pages |

## Independently verified (2026-11-18, read-only JSON-RPC against `https://rpc-test.qday.info`)

| Fact | Method | Result |
|------|--------|--------|
| Chain ID | `eth_chainId` | `0xabe5` = **44005** ✅ |
| Client | `web3_clientVersion` | `cdk-erigon/2.0-qday-v2.61.19-validium-…` (Polygon CDK / validium stack) |
| tUSD8 has code | `eth_getCode` | non-empty ✅ |
| tUSD8 decimals | `eth_call decimals()` | **6** ✅ |
| tUSD8 symbol / name | `eth_call symbol()`, `name()` | `tUSD8` / `tUSD8` ✅ |
| tUSD8 is an **upgradeable proxy** | bytecode selectors include `upgradeTo`, `upgradeToAndCall`, `implementation`, `changeAdmin`, `admin` | Token behavior can change under us (see THREAT_MODEL T10) |
| `PUSH0` (Shanghai) | `eth_call` with init code `0x5f5ff3` | supported ✅ |
| `TSTORE` / `MCOPY` / `BLOBHASH` (Cancun) | `eth_call` with init code using each opcode | **`invalid opcode`** ❌ |
| `CHAINID`, `BASEFEE` | `eth_call` | supported; CHAINID returns 44005 |
| Block tags `safe`, `finalized` | `eth_getBlockByNumber` | accepted |
| Gas price | `eth_gasPrice` | `0x3b9aca00` (1 gwei) at time of check |
| Block interval | timestamps of head vs head−100 (2026-11-19 00:59 UTC) | ~1.02 s |
| `eth_getLogs` range limit | error returned during a testnet run (2026-12-08) | **max 1,000 blocks** per request (~17 min at ~1 s blocks); PactoraPay reads logs in ≤1,000-block windows (`src/adapters/chain/logs.ts`) |
| Finality lag | `finalized` vs `latest` block timestamps (same check) | ~4,400 blocks / ~4,426 s (~74 min); `safe` = `finalized` |

**Consequences:** contracts compile with `evm_version = "shanghai"`; no transient-storage
`ReentrancyGuardTransient`, no `mcopy`. The re-verification script is `scripts/verify-platform.mjs`.

## Account abstraction on Aevum testnet (checked read-only 2026-12-08)

| Item | Finding |
|------|---------|
| Bundler | `https://bundler.qday.info` answers ERC-4337 JSON-RPC for **chain 44005**; `eth_supportedEntryPoints` → `0x0000000071727De22E5E9d8BAf0edAc6f37da032` (EntryPoint **v0.7**). Not listed in the wiki or starter kit; error format differs from Pimlico Alto (`pimlico_*` methods not found). |
| EntryPoint v0.7 | Deployed (16,035 bytes). v0.6 and v0.8 canonical addresses: no code. |
| ZeroDev Kernel v3.1 | Implementation `0xBAC849bB…4b4D`, factory `0xaac5D424…E419` and ECDSA validator `0x845ADb2C…cE57` deployed at their canonical addresses; Kernel meta-factory and v3.0 factory not deployed. |
| Other smart accounts | SimpleAccountFactory v0.7 and Safe4337Module v0.3 canonical addresses: no code. |
| Session-key module, paymaster, x402 facilitator | No addresses or endpoints published (wiki, starter kit V2). Not probed further. |
| Starter kit (Starter Guide V2, Google Drive PDF linked from qday.io/builder-challenge) | Network values, faucet, tUSD8 address, GitHub org `qday-io`, judging criteria, pre-submit checklist. Recommends ERC-4337 toolkits (Biconomy, ZeroDev, Safe) for smart accounts / session keys and ERC-8004 for Confirmation of Payee, but gives **no Aevum-specific AA, session-key or x402 endpoints**. Support: Discord (team available ~6 h/day) and a Telegram channel. |

PactoraPay therefore keeps its own contract-enforced agent grant (scope, caps, expiry, revocation). A native Kernel
smart-account adapter is feasible in principle (bundler + EntryPoint v0.7 + Kernel v3.1 + ECDSA validator exist) and is
listed in the roadmap; it was not built or tested.

## Unknown / not yet verified

- ECDSA `ecrecover` precompile behavior on this stack (expected standard; verified only by the Aevum smoke test once deployed).
- Post-quantum transaction signing support on Aevum: not verified. PactoraPay reports carry ECDSA EIP-712 signatures (checked on-chain) **plus** an ML-DSA-65 attestation checked off-chain and committed on-chain via the report nonce. No on-chain PQ verification and no PQ wallets are claimed.
- Whether sequencer blocks are ever reorged before L1 verification on this network (lag measured above; reorg frequency unknown). PactoraPay reconciles reorgs either way.
- Any working AA / session-key / x402 / ERC-8004 endpoint. Until documented working endpoints and contracts exist, PactoraPay uses EOAs plus its **own contract-enforced agent grant**, which is *not* a QDay-native session key.
