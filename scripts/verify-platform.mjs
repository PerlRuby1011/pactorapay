// Read-only re-verification of Aevum platform facts (no keys, no transactions).
//   node scripts/verify-platform.mjs [rpcUrl]
// Prints a JSON record suitable for docs/PLATFORM_NOTES.md.
const RPC = process.argv[2] ?? process.env.RPC_URL ?? 'https://rpc-test.qday.info';
const TOKEN = process.env.TOKEN_ADDRESS ?? '0x456569838f1d43009A91ebA4263147Afd7233483';

let id = 0;
async function call(method, params = []) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  return r.json();
}
const opcode = async (initCode) => {
  const r = await call('eth_call', [{ data: initCode }, 'latest']);
  return r.error ? `unsupported (${r.error.message})` : 'supported';
};
const decodeString = (hex) => {
  if (!hex || hex === '0x') return null;
  const len = parseInt(hex.slice(66, 130), 16);
  return Buffer.from(hex.slice(130, 130 + len * 2), 'hex').toString('utf8');
};

const chainId = parseInt((await call('eth_chainId')).result, 16);
const client = (await call('web3_clientVersion')).result;
const head = parseInt((await call('eth_blockNumber')).result, 16);
const latestBlock = (await call('eth_getBlockByNumber', ['0x' + head.toString(16), false])).result;
const oldBlock = (await call('eth_getBlockByNumber', ['0x' + (head - 100).toString(16), false])).result;
const safe = (await call('eth_getBlockByNumber', ['safe', false])).result;
const finalized = (await call('eth_getBlockByNumber', ['finalized', false])).result;
const code = (await call('eth_getCode', [TOKEN, 'latest'])).result;
const decimals = parseInt((await call('eth_call', [{ to: TOKEN, data: '0x313ce567' }, 'latest'])).result, 16);
const symbol = decodeString((await call('eth_call', [{ to: TOKEN, data: '0x95d89b41' }, 'latest'])).result);
const isProxy = ['3659cfe6', '4f1ef286', '5c60da1b', 'f851a440'].every((sel) => code.includes(sel));

console.log(
  JSON.stringify(
    {
      checkedAt: new Date().toISOString(),
      rpc: RPC,
      chainId,
      chainIdMatches44005: chainId === 44005,
      client,
      head,
      safeBlock: safe ? parseInt(safe.number, 16) : null,
      finalizedBlock: finalized ? parseInt(finalized.number, 16) : null,
      finalizedLagSeconds: finalized
        ? parseInt(latestBlock.timestamp, 16) - parseInt(finalized.timestamp, 16)
        : null,
      recentBlockIntervalSeconds:
        (parseInt(latestBlock.timestamp, 16) - parseInt(oldBlock.timestamp, 16)) / 100,
      token: {
        address: TOKEN,
        hasCode: !!code && code !== '0x',
        decimals,
        symbol,
        upgradeableProxySelectors: isProxy,
      },
      opcodes: {
        PUSH0: await opcode('0x5f5ff3'),
        TSTORE: await opcode('0x600160005d00'),
        MCOPY: await opcode('0x60206000600e5e00'),
        BLOBHASH: await opcode('0x60004900'),
      },
    },
    null,
    2,
  ),
);
