// Generates (once) the random local-only mnemonic used by Anvil and the local services.
import { localAccounts } from './local-chain.ts';

const { accounts } = localAccounts();
console.log(`local accounts ready (LOCAL ONLY): ${Object.keys(accounts).join(', ')}`);
