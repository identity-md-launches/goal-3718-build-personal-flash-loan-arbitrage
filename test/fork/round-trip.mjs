// Public archive observation, with all mutations confined to the disposable fork.
import { readFile } from 'node:fs/promises';
import { createClient } from '../../src/rpc/index.mjs';
import { loadRegistry } from '../../src/registry/index.mjs';
import { measureHistoricalExecution } from '../../src/execution.mjs';
import { forkInputs } from '../../src/fork/result.mjs';
import { runForkTest } from '../../src/fork/index.mjs';
import * as uni from '../../src/adapters/uniswapV3.mjs';
import * as slip from '../../src/adapters/slipstream.mjs';

const mode = process.argv[2];
if (process.argv.length > (mode === undefined ? 2 : 3) ||
    ![undefined, '--execution', '--execution-only'].includes(mode)) {
  throw new Error('Expected only optional --execution or --execution-only');
}
const registryPath = 'src/registry/base.json';
const settings = { registryPath, requestTimeoutMs: 20_000, maxSnapshotAgeSeconds: 30,
  priorityFee: { mode: 'fixed', wei: 1_000_000n }, gasSafetyMarginBps: 2000 };
const client = createClient({
  url: process.env.BASE_RPC_URL || 'https://mainnet.base.org',
  maxRps: 5, maxConcurrent: 2, maxAttempts: 2, maxRequests: 400,
  timeoutMs: settings.requestTimeoutMs,
});
try {
  const registry = await loadRegistry(registryPath);
  const evidence = JSON.parse(await readFile('evidence/chain.json', 'utf8'));
  const snapshot = {
    number: BigInt(evidence.block.number), hash: evidence.block.hash,
    timestamp: BigInt(evidence.block.timestamp),
    baseFeePerGas: BigInt(evidence.pinnedReads.baseFeePerGas.hex),
  };
  const weth = registry.tokens.WETH.address;
  const usdc = registry.tokens.USDC.address;
  const pool = venue => registry.pools.find(p => p.venue === venue &&
    [p.token0, p.token1].includes(weth) && [p.token0, p.token1].includes(usdc));
  const first = pool('uniswapV3');
  const second = pool('slipstream');
  const amountInWei = 10n ** 15n;
  const quoteLeg = async (adapter, pool, tokenIn, tokenOut, amountIn) => adapter.decodeQuote(
    await client.request('eth_call', [adapter.buildQuoteCall({ ...pool, tokenIn, tokenOut, amountIn,
      quoter: registry.venues[pool.venue].quoter.address }),
    { blockHash: snapshot.hash, requireCanonical: true }]));
  const firstQuote = await quoteLeg(uni, first, weth, usdc, amountInWei);
  const secondQuote = await quoteLeg(slip, second, usdc, weth, firstQuote.amountOut);
  const quote = {
    kind: 'quote', chainId: 8453, snapshot, intermediateToken: usdc, firstPool: first.address,
    secondPool: second.address, amountInWei, firstQuote, secondQuote,
  };
  const result = mode === '--execution-only' ? undefined : await runForkTest({ client, settings, registry, quote });
  const execution = mode !== undefined
    ? await measureHistoricalExecution({ client, settings, registry, inputs: forkInputs(registry, quote), quote })
    : undefined;
  console.log(JSON.stringify({ observedAt: new Date().toISOString(), firstQuote, secondQuote,
    result, execution, byMethod: client.stats().byMethod }, (_, value) => typeof value === 'bigint' ? String(value) : value));
  const minimumFailure = `Swap leg 2 returned ${secondQuote.amountOut} below minimum ${amountInWei}`;
  if (secondQuote.amountOut >= amountInWei ||
      (result && (result.status !== 'reverted' || result.error !== minimumFailure)) ||
      (execution && !execution.missing?.includes('execution:second-leg-minimum-output'))) {
    console.error('Pinned smoke did not reproduce the expected losing round trip');
    process.exitCode = 1;
  }
} catch (error) {
  console.error('Archive round-trip setup failed:', error.kind ?? error.name, error.status ?? '', error.code ?? '');
  process.exitCode = 1;
}
