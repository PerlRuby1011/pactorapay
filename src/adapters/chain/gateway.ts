import {
  encodeFunctionData,
  keccak256,
  type Address,
  type Chain,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
} from 'viem';
import { proofPayEscrowAbi, type EvidenceQuote, type TemperatureReport } from '@proofpay/core';
import type { OpContext, OperationRepository, PaymentGateway, TxOutcome } from '../../domain/interfaces.ts';
import type { Operation } from '../../domain/types.ts';
import { classifyError } from './errors.ts';
import type { Logger } from '../../logger.ts';

/** Serializes nonce allocation per signing wallet across all invoices in this process. */
export class NonceAllocator {
  private chains = new Map<string, Promise<unknown>>();
  constructor(
    private client: PublicClient,
    private ops: OperationRepository,
  ) {}

  /** Runs fn with exclusive access to the next nonce of `from`. */
  async withNonce<T>(from: Address, fn: (nonce: number) => Promise<T>): Promise<T> {
    const key = from.toLowerCase();
    const prev = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const mine = prev.then(() => gate);
    this.chains.set(key, mine);
    await prev.catch(() => undefined);
    try {
      const chainPending = await this.client.getTransactionCount({ address: from, blockTag: 'pending' });
      const journaled = this.ops.maxPendingNonce(from);
      const nonce = Math.max(chainPending, journaled === null ? 0 : journaled + 1);
      return await fn(nonce);
    } finally {
      release();
      if (this.chains.get(key) === mine) this.chains.delete(key);
    }
  }
}

export interface GatewayDeps {
  client: PublicClient;
  chain: Chain;
  escrow: Address;
  account: PrivateKeyAccount;
  ops: OperationRepository;
  nonces: NonceAllocator;
  confirmations: number;
  receiptTimeoutMs: number;
  log: Logger;
  /** Domain check used during reconciliation when a tx hash is unknown (e.g. replaced). */
  domainEffectVisible: (op: Operation) => Promise<boolean>;
  /** Test-only fault injection hooks (never set in production paths). */
  faults?: {
    afterSignBeforeBroadcast?: (op: Operation) => void;
    afterConfirmBeforePersist?: (op: Operation) => void;
  };
}

/**
 * Write-ahead journaled transaction submission:
 *   planned → (simulate) → signed & persisted (submitted, hash+nonce+raw) → broadcast → confirmed | failed | unknown.
 * The signed raw transaction is persisted *before* broadcast, so after a crash we can rebroadcast the exact same
 * transaction (same hash) instead of creating a second payment.
 */
export class JournaledGateway implements PaymentGateway {
  constructor(private d: GatewayDeps) {}

  purchaseEvidence(op: OpContext, q: EvidenceQuote, signature: Hex) {
    return this.run(
      op,
      encodeFunctionData({
        abi: proofPayEscrowAbi,
        functionName: 'purchaseEvidence',
        args: [q.invoiceId, q, signature],
      }),
    );
  }

  submitEvidence(op: OpContext, r: TemperatureReport, signature: Hex) {
    return this.run(
      op,
      encodeFunctionData({
        abi: proofPayEscrowAbi,
        functionName: 'submitEvidence',
        args: [r.invoiceId, r, signature],
      }),
    );
  }

  requestReview(op: OpContext, reason: number) {
    return this.run(
      op,
      encodeFunctionData({
        abi: proofPayEscrowAbi,
        functionName: 'requestReview',
        args: [op.invoiceId, reason],
      }),
    );
  }

  /** Sends calldata that is expected to revert, to demonstrate on-chain rejection (DEMO harness only). */
  async sendExpectingRevert(op: OpContext, data: Hex, gas = 500_000n): Promise<TxOutcome> {
    return this.run(op, data, { skipSimulation: true, gas });
  }

  private async run(
    op: OpContext,
    data: Hex,
    opts: { skipSimulation?: boolean; gas?: bigint } = {},
  ): Promise<TxOutcome> {
    const { ops, client, account, escrow, log } = this.d;
    let existing = ops.get(op.opKey);
    if (existing) {
      if (existing.status === 'confirmed') return confirmedOutcome(existing);
      if (existing.status === 'failed') {
        return {
          status: 'rejected',
          code: existing.errorCode ?? 'Failed',
          message: existing.errorMessage ?? 'failed',
        };
      }
      // planned / submitted / unknown: never resubmit blindly; reconcile against the chain first.
      existing = (await this.reconcile(op.opKey))!;
      if (existing.status === 'confirmed') return confirmedOutcome(existing);
      if (existing.status === 'failed') {
        return {
          status: 'rejected',
          code: existing.errorCode ?? 'Failed',
          message: existing.errorMessage ?? 'failed',
        };
      }
      if (existing.status !== 'planned') {
        return {
          status: 'pending',
          txHash: existing.txHash,
          message: 'Transaction outcome not yet known; not resubmitting',
        };
      }
    } else {
      ops.insertPlanned({ ...op, from: account.address });
    }

    if (!opts.skipSimulation) {
      try {
        await client.call({ account: account.address, to: escrow, data });
      } catch (e) {
        const c = classifyError(e);
        if (c.kind === 'rejection') {
          ops.update(op.opKey, {
            status: 'failed',
            errorCode: c.rejection.code,
            errorMessage: c.rejection.message,
          });
          return { status: 'rejected', ...c.rejection };
        }
        ops.update(op.opKey, { errorMessage: `simulation transport error: ${c.message}` });
        return {
          status: 'pending',
          txHash: null,
          message: `RPC unavailable during simulation: ${c.message}`,
        };
      }
    }

    // Sign and persist before broadcasting.
    const signed = await this.d.nonces.withNonce(account.address, async (nonce) => {
      const gas =
        opts.gas ?? ((await client.estimateGas({ account: account.address, to: escrow, data })) * 12n) / 10n;
      const fees = await client.estimateFeesPerGas().catch(() => null);
      const gasPrice = fees?.gasPrice ?? (await client.getGasPrice());
      const raw = await account.signTransaction({
        chainId: this.d.chain.id,
        to: escrow,
        data,
        nonce,
        gas,
        ...(fees?.maxFeePerGas
          ? {
              type: 'eip1559' as const,
              maxFeePerGas: fees.maxFeePerGas,
              maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? 0n,
            }
          : { type: 'legacy' as const, gasPrice }),
      });
      const txHash = keccak256(raw);
      return ops.update(op.opKey, { status: 'submitted', nonce, rawTx: raw, txHash });
    });
    log.info({ opKey: op.opKey, txHash: signed.txHash, nonce: signed.nonce }, 'tx signed and journaled');
    this.d.faults?.afterSignBeforeBroadcast?.(signed);

    try {
      await client.sendRawTransaction({ serializedTransaction: signed.rawTx! });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/already known|known transaction|nonce too low/i.test(msg)) {
        ops.update(op.opKey, { status: 'unknown', errorMessage: `broadcast error: ${msg.slice(0, 300)}` });
        return {
          status: 'pending',
          txHash: signed.txHash,
          message: 'Broadcast outcome unknown; will reconcile',
        };
      }
    }
    return this.awaitConfirmation(op.opKey);
  }

  private async awaitConfirmation(opKey: string): Promise<TxOutcome> {
    const { ops, client } = this.d;
    const op = ops.get(opKey)!;
    try {
      const receipt = await client.waitForTransactionReceipt({
        hash: op.txHash!,
        confirmations: this.d.confirmations,
        timeout: this.d.receiptTimeoutMs,
      });
      this.d.faults?.afterConfirmBeforePersist?.(op);
      if (receipt.status === 'success') {
        const done = ops.update(opKey, {
          status: 'confirmed',
          blockNumber: receipt.blockNumber,
          blockHash: receipt.blockHash,
        });
        return confirmedOutcome(done);
      }
      const rejection = await this.decodeRevert(op);
      ops.update(opKey, {
        status: 'failed',
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        errorCode: rejection.code,
        errorMessage: rejection.message,
      });
      return { status: 'rejected', ...rejection, txHash: op.txHash } as TxOutcome;
    } catch (e) {
      if ((e as { simulatedCrash?: boolean }).simulatedCrash) throw e; // test-only: behave like a process crash
      ops.update(opKey, {
        status: 'unknown',
        errorMessage: `receipt wait: ${(e as Error).message.slice(0, 200)}`,
      });
      return {
        status: 'pending',
        txHash: op.txHash,
        message: 'Timed out waiting for confirmation; outcome unknown (not a failure)',
      };
    }
  }

  /** Replays a reverted tx as eth_call at its block to recover the custom error (events are not kept on revert). */
  private async decodeRevert(op: Operation) {
    try {
      const tx = await this.d.client.getTransaction({ hash: op.txHash! });
      await this.d.client.call({
        account: tx.from,
        to: tx.to!,
        data: tx.input,
        blockNumber: tx.blockNumber! - 1n,
      });
      return {
        code: 'Reverted',
        message: 'Reverted on-chain (state changed between simulation and inclusion)',
      };
    } catch (e) {
      const c = classifyError(e);
      return c.kind === 'rejection' ? c.rejection : { code: 'Reverted', message: 'Reverted on-chain' };
    }
  }

  /**
   * Determines the true outcome of a journaled operation from chain data. Safe to call repeatedly.
   * Handles: crash before broadcast (rebroadcast same raw tx), dropped tx, replacement, timeout, reorg.
   */
  async reconcile(opKey: string): Promise<Operation | null> {
    const { ops, client, log } = this.d;
    const op = ops.get(opKey);
    if (!op) return null;
    if (op.status === 'planned') return op; // nothing was signed; caller may proceed
    if (op.status === 'failed') return op;

    if (op.status === 'confirmed') {
      // Reorg check: the recorded block must still be canonical and the receipt still present.
      const receipt = await client.getTransactionReceipt({ hash: op.txHash! }).catch(() => null);
      if (receipt && receipt.blockHash === op.blockHash) return op;
      log.warn({ opKey }, 'confirmed op no longer canonical; re-reconciling');
      ops.update(opKey, { status: 'unknown', errorMessage: 'reorg: recorded block no longer canonical' });
      return this.reconcile(opKey);
    }

    // submitted | unknown
    const receipt = await client.getTransactionReceipt({ hash: op.txHash! }).catch(() => null);
    if (receipt) {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      if (head - receipt.blockNumber + 1n < BigInt(this.d.confirmations)) return op; // still confirming
      if (receipt.status === 'success') {
        return ops.update(opKey, {
          status: 'confirmed',
          blockNumber: receipt.blockNumber,
          blockHash: receipt.blockHash,
          errorMessage: null,
        });
      }
      const rejection = await this.decodeRevert(op);
      return ops.update(opKey, {
        status: 'failed',
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        errorCode: rejection.code,
        errorMessage: rejection.message,
      });
    }

    const inPool = await client.getTransaction({ hash: op.txHash! }).catch(() => null);
    if (inPool) return op; // pending in mempool

    const latestNonce = await client.getTransactionCount({ address: op.from, blockTag: 'latest' });
    if (op.nonce !== null && latestNonce > op.nonce) {
      // Our nonce was consumed by a different transaction (replacement or external use).
      if (await this.d.domainEffectVisible(op)) {
        return ops.update(opKey, {
          status: 'confirmed',
          errorMessage: 'effect visible on-chain via a replacement transaction',
        });
      }
      return ops.update(opKey, {
        status: 'failed',
        errorCode: 'Dropped',
        errorMessage: 'nonce consumed by another transaction; effect not on-chain',
      });
    }

    // Not mined, not in pool, nonce unused: rebroadcast the identical signed transaction (idempotent by hash).
    try {
      await client.sendRawTransaction({ serializedTransaction: op.rawTx! });
      log.info({ opKey, txHash: op.txHash }, 'rebroadcast journaled transaction');
      return ops.update(opKey, { status: 'submitted', errorMessage: null });
    } catch (e) {
      return ops.update(opKey, {
        status: 'unknown',
        errorMessage: `rebroadcast failed: ${(e as Error).message.slice(0, 200)}`,
      });
    }
  }

  /**
   * Rechecks *confirmed* operations that are not yet final (above the chain's `finalized` block, and always at
   * least the last `minWindowBlocks`). A reorg that removed one turns it back into `unknown`; it is then settled
   * again (identical signed tx rebroadcast). Returns the ops whose recorded block changed or that could not settle.
   */
  async reconcileProvisional(minWindowBlocks = 64n): Promise<{ checked: number; changed: Operation[] }> {
    const head = await this.d.client.getBlockNumber({ cacheTime: 0 });
    const finalized = await this.d.client
      .getBlock({ blockTag: 'finalized' })
      .then((b) => b.number)
      .catch(() => null);
    const windowFloor = head - minWindowBlocks;
    const floor = finalized !== null && finalized < windowFloor ? finalized : windowFloor;
    const ops = this.d.ops.listConfirmedAfter(floor);
    const changed: Operation[] = [];
    for (const op of ops) {
      // reconcile() demotes a confirmation whose recorded block is no longer canonical; that is the reorg signal
      // (the re-mined block can even have the same hash, so hashes alone are not enough).
      const checked = await this.reconcile(op.opKey);
      if (checked?.status === 'confirmed' && checked.blockHash === op.blockHash) continue;
      await this.settle(op.opKey);
      changed.push(this.d.ops.get(op.opKey)!);
    }
    return { checked: ops.length, changed };
  }

  /** Waits for an open op to settle after reconcile (used on resume). */
  async settle(opKey: string): Promise<TxOutcome> {
    const op = await this.reconcile(opKey);
    if (!op) return { status: 'pending', txHash: null, message: 'unknown operation' };
    if (op.status === 'confirmed') return confirmedOutcome(op);
    if (op.status === 'failed')
      return { status: 'rejected', code: op.errorCode ?? 'Failed', message: op.errorMessage ?? '' };
    if (op.status === 'submitted' && op.txHash) return this.awaitConfirmation(opKey);
    return { status: 'pending', txHash: op.txHash, message: op.errorMessage ?? 'pending' };
  }
}

function confirmedOutcome(op: Operation): TxOutcome {
  return { status: 'confirmed', txHash: op.txHash!, blockNumber: op.blockNumber ?? 0n };
}
