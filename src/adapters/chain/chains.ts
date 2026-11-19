import { defineChain, type Chain } from 'viem';
import { foundry } from 'viem/chains';
import type { Config } from '../../config.ts';

/** Aevum testnet parameters verified 2026-11-18 (docs/PLATFORM_NOTES.md). */
export const aevumTestnet = defineChain({
  id: 44005,
  name: 'QDay Aevum Testnet',
  nativeCurrency: { name: 'tQDAY', symbol: 'tQDAY', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc-test.qday.info'] } },
  blockExplorers: { default: { name: 'Aevum Explorer', url: 'https://explorer-test.qday.info' } },
  testnet: true,
});

export function chainFor(cfg: Pick<Config, 'chainId' | 'rpcUrl'>): Chain {
  if (cfg.chainId === aevumTestnet.id) return aevumTestnet;
  if (cfg.chainId === foundry.id) return { ...foundry, rpcUrls: { default: { http: [cfg.rpcUrl] } } };
  throw new Error(`unsupported chain id ${cfg.chainId}`);
}
