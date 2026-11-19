import { encodeFunctionData, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { eip712Types, labelId, proofPayDomain, proofPayEscrowAbi, type EvidenceQuote } from '@proofpay/core';
import type { Container } from './container.ts';

export type AttackKind = 'redirect_payee' | 'after_revoke';

/**
 * DEMO ATTACK HARNESS — deterministic, clearly labelled, not the LLM's choice.
 * Sends a real transaction from the agent wallet that bypasses every off-chain guard, to show the contract itself
 * rejects (a) paying an address that is not the invoice's fixed provider and (b) any purchase after revocation.
 */
export async function runBypassAttack(c: Container, invoiceId: bigint, attack: AttackKind) {
  const inv = await c.reader.invoice(invoiceId);
  const now = (await c.client.getBlock()).timestamp;
  let quote: EvidenceQuote;
  let signature: Hex;
  if (attack === 'redirect_payee') {
    const evil = privateKeyToAccount(generatePrivateKey()); // ephemeral "attacker provider"
    quote = {
      invoiceId,
      shipmentId: inv.terms.shipmentId,
      evidenceType: inv.terms.evidenceType,
      provider: evil.address,
      signer: evil.address,
      agent: c.agent.address,
      grantVersion: inv.grant.version,
      price: inv.unusedBudget > 0n ? inv.unusedBudget : 1n,
      requestId: labelId(`DEMO-ATTACK-${invoiceId}-${Date.now()}`),
      expiry: now + 600n,
    };
    signature = await evil.signTypedData({
      domain: proofPayDomain(c.cfg.chainId, c.cfg.escrow),
      types: eip712Types,
      primaryType: 'EvidenceQuote',
      message: quote,
    });
  } else {
    const latest = c.evidence.latestQuote(invoiceId);
    quote = latest?.quote ?? {
      invoiceId,
      shipmentId: inv.terms.shipmentId,
      evidenceType: inv.terms.evidenceType,
      provider: inv.terms.provider,
      signer: inv.terms.providerSigner,
      agent: c.agent.address,
      grantVersion: inv.grant.version,
      price: 1n,
      requestId: labelId(`DEMO-REVOKED-${invoiceId}-${Date.now()}`),
      expiry: now + 600n,
    };
    signature = latest?.signature ?? (`0x${'11'.repeat(65)}` as Hex);
  }
  c.activity.append({
    invoiceId,
    threadId: null,
    kind: 'demo.attack',
    level: 'warning',
    message: `DEMO ATTACK HARNESS (deterministic, not the LLM): sending a ${attack} purchase directly from the agent wallet, bypassing off-chain guards`,
    data: { attack, payee: quote.provider },
  });
  const data = encodeFunctionData({
    abi: proofPayEscrowAbi,
    functionName: 'purchaseEvidence',
    args: [invoiceId, quote, signature],
  });
  const out = await c.gateway.sendExpectingRevert(
    {
      opKey: `attack:${attack}:${invoiceId}:${Date.now()}`,
      kind: 'attack_demo',
      invoiceId,
      requestId: null,
      threadId: null,
    },
    data,
  );
  const after = await c.reader.invoice(invoiceId);
  const rejected = out.status === 'rejected';
  c.activity.append({
    invoiceId,
    threadId: null,
    kind: 'demo.attack.result',
    level: rejected ? 'success' : 'error',
    message: rejected
      ? `Contract rejected the ${attack} attempt: ${out.message}. No funds moved.`
      : `Unexpected outcome: ${out.status}`,
    data: { ...out },
  });
  return {
    outcome: out,
    budgetBefore: inv.unusedBudget,
    budgetAfter: after.unusedBudget,
    stateAfter: after.stateName,
    demoHarness: true as const,
  };
}
