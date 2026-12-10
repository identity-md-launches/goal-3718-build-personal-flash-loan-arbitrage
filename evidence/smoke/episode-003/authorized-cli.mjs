// Smoke-only entrypoint: use the production CLI and settings loader unchanged,
// selecting an authorized HTTP provider after the loader's URL policy check.
// No endpoint is stored in this file or the recorded configuration.
import { main } from '../../../src/cli.mjs';
import { loadSettings } from '../../../src/settings.mjs';
import { createClient } from '../../../src/rpc/index.mjs';
import { appendFileSync } from 'node:fs';

const endpoint = process.env.FLASHSCAN_SMOKE_RPC_URL;
if (!endpoint) {
  console.error('FLASHSCAN_SMOKE_RPC_URL is required');
  process.exitCode = 2;
} else {
  process.exitCode = await main(process.argv.slice(2), {
    modules: {
      loadSettings: async options => ({ ...await loadSettings(options), rpcUrl: endpoint }),
      createClient: options => {
        const client = createClient(options);
        return { ...client, request: async (method, params) => {
          const value = await client.request(method, params);
          if (method === 'eth_getBlockByNumber' && params?.[0] === 'latest' && value?.hash) {
            appendFileSync('evidence/smoke/episode-003/heads.jsonl', JSON.stringify({
              observedAt: new Date().toISOString(), command: process.argv[2],
              blockNumber: BigInt(value.number).toString(), blockHash: value.hash,
              blockTimestamp: BigInt(value.timestamp).toString(),
            }) + '\n');
          }
          return value;
        } };
      },
    },
  });
}
