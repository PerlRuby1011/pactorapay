import { createConfig, http } from 'wagmi';
import { injected, mock } from 'wagmi/connectors';
import { defineChain } from 'viem';
import type { AppConfig } from './api.ts';

export function chainFromConfig(c: AppConfig) {
  return defineChain({
    id: c.chainId,
    name: c.mode === 'local' ? 'Local Anvil (MOCK)' : 'QDay Aevum Testnet',
    nativeCurrency: {
      name: c.mode === 'local' ? 'ETH (local)' : 'tQDAY',
      symbol: c.mode === 'local' ? 'ETH' : 'tQDAY',
      decimals: 18,
    },
    rpcUrls: { default: { http: [c.mode === 'local' ? `${location.origin}${c.rpcUrl}` : c.rpcUrl] } },
    blockExplorers: c.explorerUrl ? { default: { name: 'Explorer', url: c.explorerUrl } } : undefined,
    testnet: true,
  });
}

/** Local roles the demo UI may act as. These are Anvil-unlocked local-only accounts (no keys in the browser). */
export const LOCAL_ROLES = ['buyer', 'reviewer', 'supplier'] as const;

export type LocalRole = (typeof LOCAL_ROLES)[number];

/** One config per selected local role (wagmi dedupes connectors by id, so roles cannot share one config). */
export function makeWagmiConfig(c: AppConfig, role: LocalRole) {
  const chain = chainFromConfig(c);
  const connectors =
    c.mode === 'local' && c.roles[role]
      ? // Mock connector forwards signing to Anvil, which holds these local dev accounts unlocked.
        [mock({ accounts: [c.roles[role]!], features: { defaultConnected: true, reconnect: true } })]
      : [injected()];
  return createConfig({
    chains: [chain],
    connectors,
    transports: { [chain.id]: http() } as never,
    ssr: false,
  });
}
