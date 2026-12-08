import { randomBytes } from 'node:crypto';
import {
  getAddress,
  keccak256,
  encodePacked,
  toHex,
  verifyMessage,
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
} from 'viem';
import {
  Action,
  InvoiceState,
  challengeMessage,
  eip712Types,
  hashRawLog,
  proofPayDomain,
  proofPayEscrowAbi,
  proofPayReader,
  pqSignReport,
  quoteToWire,
  reportToWire,
  type EvidenceQuote,
  type SignedQuoteWireT,
  type SignedReportWireT,
  type TemperatureReport,
} from '@proofpay/core';
import type { DB } from '../../src/adapters/db/sqlite.ts';
import { getEventsChunked } from '../../src/adapters/chain/logs.ts';
import { generateReadings, shipmentById, type DemoShipment } from './fixtures.ts';

export const PROVIDER_MIGRATION = `
CREATE TABLE IF NOT EXISTS provider_quotes (
  request_id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL, agent TEXT NOT NULL, price TEXT NOT NULL,
  payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS provider_reports (
  request_id TEXT PRIMARY KEY REFERENCES provider_quotes(request_id), payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS provider_access_nonces (nonce TEXT PRIMARY KEY, used_at INTEGER NOT NULL);
`;

export class ProviderError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ProviderDeps {
  db: DB;
  client: PublicClient;
  chainId: number;
  escrow: Address;
  deployBlock: bigint;
  signer: PrivateKeyAccount;
  paymentAddress: Address;
  priceUnits: bigint;
  confirmations: number;
  audience: string; // public origin of this provider, bound into access challenges
  /** ML-DSA-65 seed; when set, every report carries a post-quantum attestation. */
  pqSeed?: Hex;
}

/** DEMO evidence provider. We operate it; it is not independent validation. */
export class DemoProvider {
  private shipments: Map<string, DemoShipment>;
  private reader: ReturnType<typeof proofPayReader>;

  constructor(private d: ProviderDeps) {
    d.db.exec(PROVIDER_MIGRATION);
    this.shipments = shipmentById();
    this.reader = proofPayReader(d.client, d.escrow);
  }

  async quote(invoiceId: bigint, agent: Address): Promise<SignedQuoteWireT> {
    await this.checkChain();
    const inv = await this.reader.invoice(invoiceId);
    if (inv.state !== InvoiceState.Funded && inv.state !== InvoiceState.EvidenceRequested)
      throw new ProviderError(409, 'invoice_not_open', `invoice is ${inv.stateName}`);
    if (
      getAddress(inv.terms.provider) !== this.d.paymentAddress ||
      getAddress(inv.terms.providerSigner) !== this.d.signer.address
    )
      throw new ProviderError(403, 'not_our_invoice', 'invoice names a different provider');
    if (!this.shipments.has(inv.terms.shipmentId.toLowerCase()))
      throw new ProviderError(404, 'unknown_shipment', 'no DEMO record for this shipment');
    const now = (await this.d.client.getBlock()).timestamp;
    const g = inv.grant;
    if (getAddress(g.agent) !== getAddress(agent) || (g.actions & Action.PURCHASE) === 0 || now > g.expiry)
      throw new ProviderError(403, 'agent_not_authorized', 'agent has no active purchase grant on-chain');

    const requestId = keccak256(encodePacked(['bytes32', 'uint256'], [toHex(randomBytes(32)), invoiceId]));
    const quote: EvidenceQuote = {
      invoiceId,
      shipmentId: inv.terms.shipmentId,
      evidenceType: inv.terms.evidenceType,
      provider: this.d.paymentAddress,
      signer: this.d.signer.address,
      agent: getAddress(agent),
      grantVersion: g.version,
      price: this.d.priceUnits,
      requestId,
      expiry: now + 600n,
    };
    const signature = await this.d.signer.signTypedData({
      domain: proofPayDomain(this.d.chainId, this.d.escrow),
      types: eip712Types,
      primaryType: 'EvidenceQuote',
      message: quote,
    });
    const wire: SignedQuoteWireT = {
      schema: 'proofpay.v1.quote',
      quote: quoteToWire(quote),
      signature,
      demo: true,
    };
    this.d.db
      .prepare(
        'INSERT INTO provider_quotes (request_id, invoice_id, agent, price, payload_json, created_at) VALUES (?,?,?,?,?,?)',
      )
      .run(
        requestId,
        invoiceId.toString(),
        quote.agent,
        quote.price.toString(),
        JSON.stringify(wire),
        Date.now(),
      );
    return wire;
  }

  /**
   * Releases a purchased report to the buyer or the paying agent. Payment is verified from chain state and the
   * EvidencePurchased log at a block with the configured number of confirmations. Idempotent per requestId.
   */
  async report(args: {
    invoiceId: bigint;
    requestId: Hex;
    nonce: string;
    expiresAt: number;
    signature: Hex;
  }): Promise<SignedReportWireT> {
    await this.checkChain();
    const nowSec = Math.floor(Date.now() / 1000);
    if (!/^[0-9a-f]{32}$/.test(args.nonce))
      throw new ProviderError(400, 'bad_nonce', 'nonce must be 16 random bytes hex');
    if (args.expiresAt < nowSec || args.expiresAt > nowSec + 300)
      throw new ProviderError(401, 'challenge_expired', 'challenge expired or too far in future');

    const q = this.d.db.prepare('SELECT * FROM provider_quotes WHERE request_id = ?').get(args.requestId) as
      { invoice_id: string; agent: string; price: string } | undefined;
    if (!q || q.invoice_id !== args.invoiceId.toString())
      throw new ProviderError(404, 'unknown_request', 'no quote with this request ID for this invoice');

    // Payment verification at a confirmed block.
    const head = await this.d.client.getBlockNumber({ cacheTime: 0 });
    const confirmedBlock = head - BigInt(Math.max(0, this.d.confirmations - 1));
    const purchase = await this.reader.purchase(args.requestId, confirmedBlock);
    if (purchase.invoiceId !== args.invoiceId || purchase.price !== BigInt(q.price))
      throw new ProviderError(
        402,
        'payment_not_confirmed',
        `payment not found at confirmed block ${confirmedBlock}`,
      );
    const logs = (await getEventsChunked(
      this.d.client,
      {
        address: this.d.escrow,
        abi: proofPayEscrowAbi,
        eventName: 'EvidencePurchased',
        args: { requestId: args.requestId },
      },
      this.d.deployBlock,
      confirmedBlock,
    )) as unknown as {
      args: { invoiceId?: bigint; provider?: Address; price?: bigint; agent?: Address };
      transactionHash: Hex;
      blockHash: Hex;
    }[];
    const ev = logs.find(
      (l) =>
        l.args.invoiceId === args.invoiceId &&
        getAddress(l.args.provider!) === this.d.paymentAddress &&
        l.args.price === BigInt(q.price) &&
        getAddress(l.args.agent!) === getAddress(q.agent),
    );
    if (!ev || logs.length !== 1)
      throw new ProviderError(
        402,
        'payment_event_mismatch',
        'EvidencePurchased event missing or inconsistent',
      );
    const receipt = await this.d.client.getTransactionReceipt({ hash: ev.transactionHash });
    if (receipt.status !== 'success' || receipt.blockHash !== ev.blockHash)
      throw new ProviderError(402, 'payment_receipt_mismatch', 'payment receipt not canonical');

    const inv = await this.reader.invoice(args.invoiceId, confirmedBlock);
    const message = challengeMessage({
      purpose: 'report-access',
      audience: this.d.audience,
      chainId: this.d.chainId,
      contract: this.d.escrow,
      invoiceId: args.invoiceId,
      requestId: args.requestId,
      nonce: args.nonce,
      expiresAt: args.expiresAt,
    });
    const allowed = [inv.buyer, q.agent as Address];
    let who: Address | null = null;
    for (const a of allowed) {
      if (await verifyMessage({ address: a, message, signature: args.signature })) who = a;
    }
    if (!who)
      throw new ProviderError(
        401,
        'bad_challenge',
        'challenge must be signed by the invoice buyer or the paying agent',
      );
    try {
      this.d.db
        .prepare('INSERT INTO provider_access_nonces (nonce, used_at) VALUES (?, ?)')
        .run(args.nonce, Date.now());
    } catch {
      throw new ProviderError(401, 'nonce_reused', 'challenge nonce already used');
    }

    const existing = this.d.db
      .prepare('SELECT payload_json FROM provider_reports WHERE request_id = ?')
      .get(args.requestId) as { payload_json: string } | undefined;
    if (existing) return JSON.parse(existing.payload_json);

    const shipment = this.shipments.get(inv.terms.shipmentId.toLowerCase());
    if (!shipment) throw new ProviderError(404, 'unknown_shipment', 'no DEMO record for this shipment');
    const readings = generateReadings(shipment, inv.terms.coverageStart, inv.terms.coverageEnd);
    const temps = readings.map((r) => r.tenthsC);
    const issuedAt = (await this.d.client.getBlock()).timestamp;
    const body: Omit<TemperatureReport, 'nonce'> = {
      invoiceId: args.invoiceId,
      shipmentId: inv.terms.shipmentId,
      evidenceType: inv.terms.evidenceType,
      provider: this.d.paymentAddress,
      requestId: args.requestId,
      observedMinTenthsC: Math.min(...temps),
      observedMaxTenthsC: Math.max(...temps),
      coverageStart: BigInt(readings[0]!.t),
      coverageEnd: BigInt(readings.at(-1)!.t),
      issuedAt,
      rawDataHash: hashRawLog(readings),
    };
    // Post-quantum attestation: ML-DSA-65 over the report (nonce excluded); the nonce then commits to it.
    const pq = this.d.pqSeed ? pqSignReport(this.d.pqSeed, this.d.chainId, this.d.escrow, body) : null;
    const report: TemperatureReport = {
      ...body,
      nonce: pq
        ? pq.nonce
        : keccak256(encodePacked(['bytes32', 'string'], [args.requestId, 'proofpay-report-nonce'])),
    };
    const signature = await this.d.signer.signTypedData({
      domain: proofPayDomain(this.d.chainId, this.d.escrow),
      types: eip712Types,
      primaryType: 'TemperatureReport',
      message: report,
    });
    const wire: SignedReportWireT = {
      schema: 'proofpay.v1.report',
      report: reportToWire(report),
      signature,
      rawLog: { readings },
      notes: shipment.notes,
      ...(pq ? { pqAttestation: pq.attestation } : {}),
      demo: true,
    };
    this.d.db
      .prepare('INSERT OR IGNORE INTO provider_reports (request_id, payload_json, created_at) VALUES (?,?,?)')
      .run(args.requestId, JSON.stringify(wire), Date.now());
    const stored = this.d.db
      .prepare('SELECT payload_json FROM provider_reports WHERE request_id = ?')
      .get(args.requestId) as {
      payload_json: string;
    };
    return JSON.parse(stored.payload_json);
  }

  private async checkChain() {
    const id = await this.d.client.getChainId();
    if (id !== this.d.chainId)
      throw new ProviderError(503, 'wrong_chain', `RPC chain ${id} != configured ${this.d.chainId}`);
  }
}
