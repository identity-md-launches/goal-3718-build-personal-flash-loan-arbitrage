// Owner-invoked, genuine archive-backed reproduction for the MERGED checkout.
// No fixture injection; only the production provider and peer modules are used.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from '../../src/rpc/client.mjs';
import { makeExecutionInputsProvider } from '../../src/execution.mjs';

const integer = value => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw Error('invalid quote integer');
  return BigInt(value);
};
export function executionArgs(record, registry) {
  if (!['quote', 'delayed_recheck'].includes(record?.kind) || record.chainId !== 8453) throw Error('invalid quote record');
  const pool = address => {
    const matches = registry.pools.filter(p => p.address.toLowerCase() === address?.toLowerCase());
    if (matches.length !== 1) throw Error('quote pool absent from registry');
    return matches[0];
  };
  const quote = q => ({ amountOut: integer(q.amountOut), sqrtPriceX96After: integer(q.sqrtPriceX96After),
    initializedTicksCrossed: q.initializedTicksCrossed, quoterGasEstimate: integer(q.quoterGasEstimate) });
  return {
    route: { tokenIn: registry.tokens.WETH.address, intermediateToken: record.intermediateToken,
      firstPool: pool(record.firstPool), secondPool: pool(record.secondPool) },
    snapshot: { number: integer(record.snapshot.number), hash: record.snapshot.hash,
      timestamp: integer(record.snapshot.timestamp), baseFeePerGas: integer(record.snapshot.baseFeePerGas) },
    amountIn: integer(record.amountInWei), firstQuote: quote(record.firstQuote), secondQuote: quote(record.secondQuote),
  };
}

async function main(argv) {
  let configPath, quotePath, historical = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && !configPath) configPath = argv[++i];
    else if (argv[i] === '--quote' && !quotePath) quotePath = argv[++i];
    else if (argv[i] === '--historical' && !historical) historical = true;
    else throw Error('invalid arguments');
  }
  if (!configPath || !quotePath) throw Error('usage');
  const { loadSettings } = await import('../../src/settings.mjs');
  const { loadRegistry } = await import('../../src/registry/index.mjs');
  const settings = await loadSettings({ configPath });
  const registry = await loadRegistry(settings.registryPath);
  const args = executionArgs(JSON.parse(await readFile(quotePath, 'utf8')), registry);
  if (historical) {
    // Explicit research mode only; canonicality and unchanged timestamp/state
    // still apply. Never label an old quote as a current scan opportunity.
    settings.maxSnapshotAgeSeconds = Math.max(settings.maxSnapshotAgeSeconds,
      Math.ceil(Date.now() / 1000) - Number(args.snapshot.timestamp) + 300);
  }
  const client = createClient({ url: settings.rpcUrl, maxRps: settings.requestsPerSecond,
    maxConcurrent: settings.maxConcurrentRequests, timeoutMs: settings.requestTimeoutMs,
    maxRetries: settings.maxAttempts - 1, backoffBaseMs: settings.retryBaseDelayMs,
    backoffMaxMs: settings.retryMaxDelayMs, maxRequests: settings.maxRequestsPerRun });
  const result = await makeExecutionInputsProvider({ client, settings, registry })(args);
  console.log(JSON.stringify({ kind: 'execution_input_measurement', observation: historical ? 'historical-reproduction' : 'current-snapshot',
    realizedLiveProfitWei: 0n, ...result }, (_, value) => typeof value === 'bigint' ? value.toString() : value));
  return result?.gas && result?.tx ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) {
    const reason = ['ReorgError', 'StaleError'].includes(error?.name) ? error.name : 'reproduction-unavailable';
    console.error(JSON.stringify({ incomplete: true, missing: [`execution:${reason}`] }));
    process.exitCode = 1;
  }
}
