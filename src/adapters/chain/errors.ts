import { BaseError, ContractFunctionRevertedError, decodeErrorResult, type Hex } from 'viem';
import {
  GrantErrorCodes,
  proofPayEscrowAbi,
  QuoteErrorCodes,
  ReportErrorCodes,
  stateName,
} from '@proofpay/core';

export interface DecodedRejection {
  code: string; // e.g. QuoteInvalid(2)
  message: string; // plain language
}

/** Turns a contract revert into a stable code + plain-language message. Reverted txs keep no events. */
export function explainRevert(errorName: string, args: readonly unknown[] = []): DecodedRejection {
  const n = Number(args[0] ?? 0);
  switch (errorName) {
    case 'QuoteInvalid':
      return {
        code: `QuoteInvalid(${n})`,
        message: `Contract rejected quote: ${QuoteErrorCodes[n] ?? 'unknown'}`,
      };
    case 'ReportInvalid':
      return {
        code: `ReportInvalid(${n})`,
        message: `Contract rejected report: ${ReportErrorCodes[n] ?? 'unknown'}`,
      };
    case 'GrantInvalid':
      return {
        code: `GrantInvalid(${n})`,
        message: `Agent authority check failed: ${GrantErrorCodes[n] ?? 'unknown'}`,
      };
    case 'InvalidState':
      return { code: `InvalidState(${n})`, message: `Not allowed while invoice is ${stateName(n)}` };
    case 'Unauthorized':
      return {
        code: 'Unauthorized',
        message: 'Caller is not authorized for this action (revoked or wrong role)',
      };
    case 'InvalidSignature':
      return { code: 'InvalidSignature', message: 'Signature does not match the invoice provider signer' };
    case 'DeadlinePassed':
      return { code: 'DeadlinePassed', message: 'Settlement deadline has passed' };
    case 'EnforcedPause':
      return { code: 'EnforcedPause', message: 'Contract is paused for new activity' };
    default:
      return { code: errorName, message: `Contract rejected the call (${errorName})` };
  }
}

/** Distinguishes business rejections (deterministic reverts) from transport/unknown errors. */
export function classifyError(
  err: unknown,
): { kind: 'rejection'; rejection: DecodedRejection } | { kind: 'transport'; message: string } {
  if (err instanceof BaseError) {
    const revert = err.walk(
      (e) => e instanceof ContractFunctionRevertedError,
    ) as ContractFunctionRevertedError | null;
    if (revert?.data?.errorName) {
      return { kind: 'rejection', rejection: explainRevert(revert.data.errorName, revert.data.args ?? []) };
    }
    const raw = findRevertData(err);
    if (raw) {
      try {
        const d = decodeErrorResult({ abi: proofPayEscrowAbi, data: raw });
        return {
          kind: 'rejection',
          rejection: explainRevert(d.errorName, (d.args ?? []) as readonly unknown[]),
        };
      } catch {
        /* fallthrough */
      }
    }
    if (/execution reverted/i.test(err.message)) {
      return {
        kind: 'rejection',
        rejection: { code: 'Reverted', message: 'Contract reverted without a known error' },
      };
    }
    return { kind: 'transport', message: err.shortMessage };
  }
  return { kind: 'transport', message: err instanceof Error ? err.message : String(err) };
}

function findRevertData(err: BaseError): Hex | null {
  let found: Hex | null = null;
  err.walk((e) => {
    const d = (e as { data?: unknown }).data;
    if (typeof d === 'string' && d.startsWith('0x') && d.length >= 10) found = d as Hex;
    return false;
  });
  return found;
}
