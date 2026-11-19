import { createWalletClient, getAddress, http, maxUint256, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Action, Policy, TimeoutOutcome, labelId, mockUsd8Abi, proofPayEscrowAbi } from '@proofpay/core';
import type { Config } from '../src/config.ts';
import { chainFor } from '../src/adapters/chain/chains.ts';

/** Scripted on-chain buyer/reviewer actions for demos and E2E tests (local keys only). */
export function actors(cfg: Config, client: PublicClient, keys?: { buyer: Hex; reviewer: Hex }) {
  const keyFor = (role: 'buyer' | 'reviewer') => keys?.[role] ?? (cfg.localKeys?.[role] as Hex | undefined);
  if (!keyFor('buyer') || !keyFor('reviewer'))
    throw new Error('buyer/reviewer keys required (local mode or explicit)');
  const chain = chainFor(cfg);
  const wallet = (role: 'buyer' | 'reviewer') =>
    createWalletClient({
      account: privateKeyToAccount(keyFor(role)!),
      chain,
      transport: http(cfg.rpcUrl),
    });
  const buyer = wallet('buyer');
  const reviewer = wallet('reviewer');
  const wait = async (hash: Hex) => {
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
    return r;
  };

  return {
    buyer,
    reviewer,
    async createFundedInvoice(
      shipmentLabel: string,
      o: { budget?: bigint; grant?: boolean; perCap?: bigint; totalCap?: bigint; principal?: bigint } = {},
    ) {
      const now = (await client.getBlock()).timestamp;
      const allowance = await client.readContract({
        address: cfg.token,
        abi: mockUsd8Abi,
        functionName: 'allowance',
        args: [buyer.account.address, cfg.escrow],
      });
      const need = (o.principal ?? 20_000_000n) + (o.budget ?? 500_000n);
      if (allowance < need)
        await wait(
          await buyer.writeContract({
            address: cfg.token,
            abi: mockUsd8Abi,
            functionName: 'approve',
            // local mock: unlimited; real token: approve exactly what this invoice needs
            args: [cfg.escrow, cfg.tokenIsMock ? maxUint256 : need],
          }),
        );
      const terms = {
        supplier: getAddress(cfg.roles.supplier!),
        reviewer: getAddress(cfg.roles.reviewer!),
        provider: getAddress(cfg.roles.provider!),
        providerSigner: getAddress(cfg.roles.providerSigner!),
        principal: o.principal ?? 20_000_000n, // 20 (illustrative)
        shipmentId: labelId(shipmentLabel),
        evidenceType: labelId('TEMPERATURE_LOG_V1'),
        minTempTenthsC: 20,
        maxTempTenthsC: 80,
        coverageStart: now - 2n * 86400n,
        coverageEnd: now - 3600n,
        settlementDeadline: now + 7n * 86400n,
        maxReportAge: 86400,
        reviewWindow: 2 * 86400,
        reviewPolicy: Policy.REVIEWER_MAY_RELEASE | Policy.REVIEWER_MAY_REFUND,
        reviewTimeoutOutcome: TimeoutOutcome.RefundBuyer,
      } as const;
      const { result: id, request } = await client.simulateContract({
        account: buyer.account,
        address: cfg.escrow,
        abi: proofPayEscrowAbi,
        functionName: 'createInvoice',
        args: [terms],
      });
      await wait(await buyer.writeContract(request));
      await wait(
        await buyer.writeContract({
          address: cfg.escrow,
          abi: proofPayEscrowAbi,
          functionName: 'fundPrincipal',
          args: [id],
        }),
      );
      await wait(
        await buyer.writeContract({
          address: cfg.escrow,
          abi: proofPayEscrowAbi,
          functionName: 'fundEvidenceBudget',
          args: [id, o.budget ?? 500_000n],
        }),
      );
      if (o.grant !== false) {
        await wait(
          await buyer.writeContract({
            address: cfg.escrow,
            abi: proofPayEscrowAbi,
            functionName: 'grantAgent',
            args: [
              id,
              getAddress(cfg.roles.agent!),
              Action.ALL,
              now + 3n * 86400n,
              o.perCap ?? 200_000n,
              o.totalCap ?? 500_000n,
            ],
          }),
        );
      }
      return id;
    },
    async revoke(id: bigint) {
      return wait(
        await buyer.writeContract({
          address: cfg.escrow,
          abi: proofPayEscrowAbi,
          functionName: 'revokeAgent',
          args: [id],
        }),
      );
    },
    async review(id: bigint, release: boolean) {
      return wait(
        await reviewer.writeContract({
          address: cfg.escrow,
          abi: proofPayEscrowAbi,
          functionName: 'resolveReview',
          args: [id, release],
        }),
      );
    },
    async withdrawBudget(id: bigint) {
      return wait(
        await buyer.writeContract({
          address: cfg.escrow,
          abi: proofPayEscrowAbi,
          functionName: 'withdrawUnusedBudget',
          args: [id],
        }),
      );
    },
    balance: (addr: `0x${string}`) =>
      client.readContract({ address: cfg.token, abi: mockUsd8Abi, functionName: 'balanceOf', args: [addr] }),
  };
}
