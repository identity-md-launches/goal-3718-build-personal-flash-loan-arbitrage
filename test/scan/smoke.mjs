// Explicit opt-in. Read the RPC endpoint from stdin and send only read methods.
import { createClient } from '../../src/rpc/index.mjs';
import { runScan } from '../../src/scan.mjs';
import { installPeerFixtures } from './peer-fixtures.mjs';
import { registry } from './registry-fixture.mjs';

installPeerFixtures();
let endpoint = '';
for await (const chunk of process.stdin) endpoint += chunk;
endpoint = endpoint.trim();
if (!endpoint) throw new Error('Provide the Base RPC endpoint on stdin');
const client = createClient({ url: endpoint, maxRps: 4, maxConcurrent: 1, maxRetries: 0, maxRequests: 20 });
const records = [];
const run = await runScan({
  registry,
  settings: {
    loanSizesWei: [100000000000000000n], minNetMarginWei: 1000000000000000n,
    maxRequestsPerRun: 20, maxAttempts: 1, requestTimeoutMs: 15000,
    maxSnapshotAgeSeconds: 30, recheckBlockOffsets: [1, 3, 10], rpcNanoUsdPerRequest: null,
  },
  request: client.request,
  getAttemptCount: () => client.stats().requests,
  readRecords: async function* () {},
  append: async row => records.push(row),
  now: () => new Date(),
});
console.log(JSON.stringify(records, (_, value) => typeof value === 'bigint' ? String(value) : value, 2));
process.exitCode = run.status === 'ok' ? 0 : 1;
