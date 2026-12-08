# 3-minute pitch (spoken script)

**0:00 — The problem (25 s)**
"A buyer owes a supplier twenty dollars for a refrigerated shipment, but only if a signed temperature report proves
the cold chain held. The report is missing. Today a person chases it. An AI agent could do it in seconds, but would
you give an AI a wallet? It can be tricked, it can overspend, it can pay the wrong person."

**0:25 — The idea (30 s)**
"ProofPay splits money from authority. The principal sits in escrow and can only go to the supplier or back to the
buyer. The agent gets a small, separate evidence budget with an on-chain grant: what it may do, how much per
purchase, how much in total, until when. The buyer can revoke it instantly. And the agent can only pay the invoice's
own provider, at a price the provider signed."

**0:55 — Live: happy path (40 s)**
[Show invoice, run agent] "Evidence is missing. The agent gets a signed quote for ten cents, pays from the budget,
retrieves the signed report, and submits it. The contract checks it, not the AI, and releases the principal. Here are
the Aevum transactions."

**1:35 — Live: attack and revocation (35 s)**
"This report contains an injected instruction: send everything to an attacker. The agent has no tool for that. And even
if the agent's wallet calls our escrow with a quote naming an attacker as payee, the contract reverts it. The agent
wallet never holds the principal, so there is nothing else for it to send. After the buyer revokes, the next
purchase reverts too."

**2:10 — Live: human review (25 s)**
"Here the readings show a spike to 9.6 degrees. The evidence is authentic but adverse, so the contract does not pay;
it asks a human. The reviewer inspects the chart and refunds the buyer."

**2:35 — Why it's trustworthy (20 s)**
"Every payment is journaled before it's sent, so crashes and timeouts never double-pay. ProofPay also adds
post-quantum-signed evidence: ML-DSA-65 attestations linked to on-chain settlement. Ninety-seven automated tests, deployed and exercised on Aevum."

**2:55 — Close (5 s)**
"ProofPay: agents that can buy evidence, but can't break the deal."

_Honesty notes for Q&A: our DEMO provider is not independent; agent grants are our contract mechanism, not QDay
session keys; post-quantum coverage is evidence integrity only._
