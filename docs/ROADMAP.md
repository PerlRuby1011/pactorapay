# Roadmap (realistic, not committed dates)

| Stage | Item | Precondition |
|-------|------|--------------|
| Challenge MVP | Aevum testnet deployment, live E2E for scenarios 1–4, measured timings and gas | Approval + funded testnet wallets |
| Challenge MVP | Recorded Claude agent evaluation on all scenarios | API key + approval to spend |
| Next | Native AA / session-key adapter behind `PaymentGateway` | QDay publishes working EntryPoint, bundler and session-key module addresses |
| Next | x402 adapter for evidence purchase | Documented, reachable facilitator endpoint |
| Next | Independent evidence providers (real logger vendors) with key rotation for **new** invoices | Provider partnerships; existing invoices keep their fixed signer |
| Later | PostgreSQL journal + Postgres checkpointer for multiple workers | Load that a single worker cannot serve |
| Later | Additional evidence types via `EvidenceRules` modules (humidity, shock) | Demonstrated buyer demand |
| Done (MVP) | ML-DSA-65 report attestation, off-chain verified, committed via report nonce | — |
| Research | On-chain ML-DSA verification / PQ provider-key binding in invoice terms | A verified, affordable chain precompile; new contract version |

Mainnet: QDay states a Q1 2027 target; treat it as changeable.

## Business hypothesis

A fee per resolved invoice or per evidence purchase, paid by the buyer who today chases missing documents manually.
Intended audience: purchasing teams that receive temperature-sensitive goods under payment-on-evidence terms.
No market-size, customer, compliance or performance claims are made.

## Reusable module example

`packages/proofpay-core` exposes the generated ABI, EIP-712 types, zod schemas and a typed reader. Another app can
create an evidence-gated escrow, accept provider-signed quotes and verify reports with the same types:

```ts
import { proofPayReader, proofPayDomain, eip712Types, SignedReportWire, reportFromWire } from '@proofpay/core';
const reader = proofPayReader(publicClient, escrowAddress);
const invoice = await reader.invoice(1n);
const report = reportFromWire(SignedReportWire.parse(json).report);
```
