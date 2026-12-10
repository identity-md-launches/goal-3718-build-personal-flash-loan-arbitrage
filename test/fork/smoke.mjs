import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { keccak256 } from '../../src/codec/index.mjs';
import { checkOrigin, createArchiveReader } from '../../src/fork/bridge.mjs';
import { withPinnedAnvil } from '../../src/fork/index.mjs';
import { createClient } from '../../src/rpc/index.mjs';

const args = process.argv.slice(2);
assert.ok(args.length === 0 || args.length === 1 && args[0] === '--anvil', 'Expected only optional --anvil');
const { block, entries: [morpho] } = JSON.parse(await readFile(new URL('../../evidence/morpho.json', import.meta.url)));
const snapshot = { number: BigInt(block.number), hash: block.hash };
const client = createClient({
  url: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
  maxRps: 4, maxConcurrent: 2, timeoutMs: 5000, maxRetries: 0, maxRequests: 30,
});

try {
  const params = [morpho.address, 'latest'];
  let code;
  if (args.includes('--anvil')) {
    code = await withPinnedAnvil({ client, settings: { requestTimeoutMs: 5000 }, snapshot },
      ({ request }) => request('eth_getCode', params));
  } else {
    await checkOrigin(client.request, snapshot, 'Upstream');
    const reader = createArchiveReader({ client, snapshot });
    const reply = await reader.dispatch({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params });
    await checkOrigin(client.request, snapshot, 'Upstream');
    if (reply.error) throw new Error(reply.error.message);
    code = reply.result;
  }
  const codeSizeBytes = (code.length - 2) / 2;
  const codeHash = keccak256(code);
  assert.equal(codeSizeBytes, morpho.codeSizeBytes);
  assert.equal(codeHash, morpho.codeKeccak256);
  console.log(JSON.stringify({
    observedAt: new Date().toISOString(), mode: args.length ? 'anvil-read' : 'archive-dispatch',
    blockNumber: block.number, blockHash: block.hash, codeSizeBytes, codeHash,
    byMethod: client.stats().byMethod,
  }));
} catch {
  console.error('Read-only Morpho smoke failed at the captured Base block');
  process.exitCode = 1;
}
