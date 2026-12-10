import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadSettings, SettingsError } from '../../src/settings.mjs';
import { acquireWriterLock, clientOptions, main, makeRedactor, paceBatchItems, parseArgs } from '../../src/cli.mjs';
import { runPreflight } from '../../src/preflight.mjs';
import { openStore } from '../../src/store/index.mjs';

const root = resolve('test/scratch');
mkdirSync(root, { recursive: true });
const example = JSON.parse(readFileSync('config/config.example.json', 'utf8'));
const addr = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const hash = `0x${'ab'.repeat(32)}`;
const parentHash = `0x${'cd'.repeat(32)}`;
const block = { number: '0x64', hash, parentHash, timestamp: '0x3e8', baseFeePerGas: '0x10' };
const snapshot = { number: 100n, hash, timestamp: 1000n, baseFeePerGas: 16n };
const ref = (address) => ({ address, evidenceRefs: ['evidence/fixture.json'] });
const registry = {
  chainId: 8453,
  tokens: { WETH: { ...ref(addr(1)), decimals: 18 }, USDC: { ...ref(addr(2)), decimals: 6 }, cbBTC: { ...ref(addr(3)), decimals: 8 } },
  venues: { uniswapV3: { factory: ref(addr(4)), quoter: ref(addr(5)) }, slipstream: { factory: ref(addr(6)), quoter: ref(addr(7)) } },
  morpho: { ...ref(addr(8)), wethFlashLoanFeeBps: 0 }, feeOracle: ref(addr(9)), multicall: null,
  pools: [
    { ...ref(addr(10)), venue: 'uniswapV3', token0: addr(1), token1: addr(2), fee: 500 },
    { ...ref(addr(11)), venue: 'slipstream', token0: addr(1), token1: addr(2), tickSpacing: 100 },
  ],
};
function workspace(config = example) {
  const cwd = mkdtempSync(join(root, 'run-'));
  writeFileSync(join(cwd, 'config.json'), JSON.stringify(config));
  return cwd;
}
function io(cwd, modules = {}, env = {}) {
  let out = '', err = '';
  return {
    cwd, env, modules,
    stdout: { write: x => { out += x; } }, stderr: { write: x => { err += x; } },
    output: () => ({ out, err }),
  };
}
const records = async (directory) => Array.fromAsync(openStore(directory).read());

test('settings: strict units, URL policy, duplicate and bound validation', async () => {
  const cwd = workspace();
  const settings = await loadSettings({ configPath: 'config.json', cwd, env: {} });
  assert.deepEqual(settings.loanSizesWei, [100000000000000000n, 500000000000000000n, 1000000000000000000n]);
  assert.equal(settings.minNetMarginWei, 1000000000000000n);
  assert.equal(settings.rpcNanoUsdPerRequest, null);
  assert.equal(settings.priorityFee.wei, 1000000n);
  assert.equal(settings.dataDirectory, join(cwd, 'data'));
  assert.deepEqual(clientOptions(settings), {
    url: 'https://mainnet.base.org', maxRps: 4, maxConcurrent: 2, timeoutMs: 10000,
    maxRetries: 2, backoffBaseMs: 250, backoffMaxMs: 4000, maxRequests: 1200,
  });
  const overridden = await loadSettings({ configPath: 'config.json', cwd, env: { BASE_RPC_URL: 'http://127.0.0.1:8545' } });
  assert.equal(overridden.rpcUrl, 'http://127.0.0.1:8545');
  for (const patch of [
    { extra: 1 }, { loanSizesWeth: ['0.1', '0.10'] }, { loanSizesWeth: ['0.0000000000000000001'] },
    { recheckBlockOffsets: [1, 1] }, { maxAttempts: 0 }, { retryBaseDelayMs: 5000 },
    { rpcUrl: 'http://remote.example/path/secret' }, { priorityFee: { mode: 'auto', wei: '1' } },
  ]) {
    writeFileSync(join(cwd, 'invalid.json'), JSON.stringify({ ...example, ...patch }));
    await assert.rejects(loadSettings({ configPath: 'invalid.json', cwd, env: {} }), SettingsError);
  }
});

test('usage and invalid config return 2 without a journal', async () => {
  assert.throws(() => parseArgs(['fork-test']), /quote-id/);
  assert.throws(() => parseArgs(['scan', '--csv', 'x']), /Unsupported/);
  assert.equal(parseArgs(['scan', '--once']).once, true);
  const cwd = workspace({ ...example, maxAttempts: 0 });
  const capture = io(cwd);
  assert.equal(await main(['scan', '--config', 'config.json'], capture), 2);
  assert.match(capture.output().err, /maxAttempts/);
});

test('preflight rejects wrong chain before state reads', async () => {
  const calls = [];
  const client = {
    request: async method => { calls.push(method); return method === 'eth_chainId' ? '0x1' : block; },
  };
  const result = await runPreflight({ client, settings: { maxSnapshotAgeSeconds: 30 }, registry, now: () => 1_000_000 });
  assert.equal(result.ready, false);
  assert.equal(result.rpcChainId, 1n);
  assert.deepEqual(calls, ['eth_chainId', 'eth_getBlockByNumber']);
});

test('CLI preflight persists wrong-chain result and returns runtime exit 1', async () => {
  const cwd = workspace();
  const capture = io(cwd, {
    loadRegistry: async () => registry,
    createClient: () => ({
      request: async method => method === 'eth_chainId' ? '0x1' : block,
      stats: () => ({ requests: 2 }),
    }),
  });
  assert.equal(await main(['preflight', '--config', 'config.json'], capture), 1);
  assert.equal(JSON.parse(capture.output().out).ready, false);
  const saved = await records(join(cwd, 'data'));
  assert.equal(saved.filter(x => x.kind === 'preflight').length, 1);
  assert.equal(saved.filter(x => x.kind === 'run').length, 1);
  assert.equal(saved.find(x => x.kind === 'run').status, 'failed');
});

test('preflight marks unavailable pinned reads and remains unready', async () => {
  const client = {
    request: async (method, params) => {
      if (method === 'eth_chainId') return '0x2105';
      if (method === 'eth_getBlockByNumber') return block;
      assert.equal(params.at(-1)?.blockHash, hash);
      throw new Error('archive state unavailable');
    },
  };
  const settings = { maxSnapshotAgeSeconds: 30, loanSizesWei: [1n], priorityFee: { wei: 1n } };
  const result = await runPreflight({ client, settings, registry, now: () => 1_000_000 });
  assert.equal(result.ready, false);
  assert.equal(result.snapshot.hash, hash);
  assert(result.checks.some(x => x.status === 'unavailable' && x.name.startsWith('code.')));
  assert(result.checks.some(x => x.name === 'canonical' && x.status === 'ok'));
});

test('redactor removes provider credentials but preserves evidence links', () => {
  const url = 'https://user:password@rpc.example/privateKeyPath?token=topsecret123';
  const scrub = makeRedactor(url);
  const result = scrub.string(`failed ${url} password topsecret123 https://basescan.org/address/abc`);
  assert(!result.includes('password'));
  assert(!result.includes('topsecret123'));
  assert(!result.includes('privateKeyPath'));
  assert.match(result, /basescan.org/);
});

test('batch facade dispatches each RPC item through the shared item limiter', async () => {
  const methods = [];
  const client = paceBatchItems({
    request: async (method, params) => { methods.push([method, params]); return method; },
    batch: async () => { throw new Error('transport batch bypassed item pacing'); },
  });
  assert.deepEqual(await client.batch([{ method: 'eth_chainId' }, { method: 'eth_call', params: [1, 2] }]), ['eth_chainId', 'eth_call']);
  assert.deepEqual(methods, [['eth_chainId', []], ['eth_call', [1, 2]]]);
});

test('single writer lock rejects overlap and recovers a dead PID', () => {
  const directory = join(workspace(), 'data');
  const unlock = acquireWriterLock(directory);
  assert.throws(() => acquireWriterLock(directory), /already in use/);
  unlock();
  writeFileSync(join(directory, '.flashscan.lock'), JSON.stringify({ pid: 2147483647 }));
  const unlock2 = acquireWriterLock(directory);
  unlock2();
});

test('scan dispatch binds execution provider, persists one run, attempts and pricing', async () => {
  const cwd = workspace({ ...example, rpcUsdPerRequest: '0.000001234' });
  const capture = io(cwd, {
    loadRegistry: async () => registry,
    createClient: options => {
      assert.equal(options.maxRetries, 2);
      let attempts = 0;
      return { request: async method => { assert.equal(method, 'eth_chainId'); attempts++; return '0x2105'; }, stats: () => ({ requests: attempts }) };
    },
    makeExecutionInputsProvider: args => {
      assert.equal(args.registry, registry);
      return async () => null;
    },
    runScan: async ctx => {
      assert.equal(typeof ctx.getExecutionInputs, 'function');
      assert.equal(ctx.getAttemptCount(), 0);
      await ctx.request('eth_chainId', []);
      await ctx.append({ kind: 'quote', id: 'quote-1', chainId: 8453, recordedAt: new Date().toISOString(),
        snapshot, firstPool: addr(10), secondPool: addr(11), amountInWei: 1n, qualifies: false });
      await ctx.append({ kind: 'run', id: 'ignored-peer-run' });
      return { snapshot, quoteCount: 1, qualifiedCount: 0, recheckCount: 0, forkSimulationCount: 0, status: 'ok', errors: [] };
    },
  });
  assert.equal(await main(['scan', '--once', '--config', 'config.json'], capture), 0);
  const lines = await records(join(cwd, 'data'));
  assert.equal(lines.filter(x => x.kind === 'run').length, 1);
  assert.equal(lines.filter(x => x.kind === 'quote').length, 1);
  assert.equal(lines.find(x => x.kind === 'run').rpcAttempts, 1);
  assert.equal(lines.find(x => x.kind === 'run').rpcSpendNanoUsd, '1234');
  assert.equal(lines.find(x => x.kind === 'quote').amountInWei, '1');
});

test('report reads local records, writes CSV, and records zero RPC attempts', async () => {
  const cwd = workspace();
  const capture = io(cwd, { report: {
    buildReport: async source => ({ quoteCount: (await Array.fromAsync(source)).filter(x => x.kind === 'quote').length }),
    renderCsv: () => 'kind,id\r\n',
  } });
  assert.equal(await main(['report', '--config', 'config.json', '--csv', 'report.csv'], capture), 0);
  assert.equal(readFileSync(join(cwd, 'report.csv'), 'utf8'), 'kind,id\r\n');
  assert.equal(JSON.parse(capture.output().out).quoteCount, 0);
  assert.equal((await records(join(cwd, 'data'))).find(x => x.kind === 'run').rpcAttempts, 0);
});

test('fork-test dispatch emits one JSON object and journals missing gas reasons', async () => {
  const cwd = workspace(), directory = join(cwd, 'data');
  openStore(directory, { runId: 'earlier' }).append('quote', {
    id: 'selected', chainId: 8453, recordedAt: new Date().toISOString(), snapshot,
    routeKey: 'route', firstPool: addr(10), secondPool: addr(11), intermediateToken: addr(2),
    amountInWei: 10n, firstQuote: { amountOut: 5n }, secondQuote: { amountOut: 11n },
  });
  const capture = io(cwd, {
    loadRegistry: async () => registry,
    createClient: () => {
      let attempts = 0;
      return { request: async method => { attempts++; return method === 'eth_chainId' ? '0x2105' : block; }, stats: () => ({ requests: attempts }) };
    },
    runForkTest: async ({ quote }) => {
      assert.equal(quote.amountInWei, 10n);
      return { schemaVersion: 1, chainId: 8453, blockNumber: '100', blockHash: hash,
        firstPool: addr(10), secondPool: addr(11), amountInWei: '10', status: 'repaid',
        initialWethWei: '0', afterRepayWethWei: '1', deltaWethWei: '1', gasUsed: null, gasSource: null,
        gasMissing: ['execution:artifact-unavailable'], error: null };
    },
  });
  assert.equal(await main(['fork-test', '--quote-id', 'selected', '--config', 'config.json'], capture), 0);
  assert.equal(capture.output().out.trim().split('\n').length, 1);
  assert.equal(JSON.parse(capture.output().out).status, 'repaid');
  const lines = await records(directory);
  const simulations = lines.filter(x => x.kind === 'fork_simulated');
  assert.equal(simulations.length, 1);
  assert.equal(simulations[0].gas, null);
  assert.deepEqual(simulations[0].gasMissing, ['execution:artifact-unavailable']);
  assert.equal(lines.filter(x => x.kind === 'run').length, 1);
});

test('fork-test unavailable still emits one JSON object and exits 1', async () => {
  const cwd = workspace(), directory = join(cwd, 'data');
  openStore(directory, { runId: 'earlier' }).append('quote', {
    id: 'selected', chainId: 8453, recordedAt: new Date().toISOString(), snapshot,
    routeKey: 'route', firstPool: addr(10), secondPool: addr(11), intermediateToken: addr(2),
    amountInWei: 10n, firstQuote: { amountOut: 5n }, secondQuote: { amountOut: 11n },
  });
  const capture = io(cwd, {
    loadRegistry: async () => registry,
    createClient: () => {
      let attempts = 0;
      return { request: async method => { attempts++; return method === 'eth_chainId' ? '0x2105' : block; }, stats: () => ({ requests: attempts }) };
    },
    runForkTest: async () => { throw new Error('archive state unavailable'); },
  });
  assert.equal(await main(['fork-test', '--quote-id', 'selected', '--config', 'config.json'], capture), 1);
  assert.equal(capture.output().out.trim().split('\n').length, 1);
  assert.equal(JSON.parse(capture.output().out).status, 'unavailable');
  const saved = await records(directory);
  assert.equal(saved.filter(x => x.kind === 'fork_simulated').length, 1);
  assert.equal(saved.find(x => x.kind === 'run').status, 'failed');
});

test('runtime failures are redacted in stderr and persisted run, exit 1', async () => {
  const cwd = workspace({ ...example, rpcUrl: 'https://user:password@rpc.example/private?token=secret123' });
  const capture = io(cwd, {
    loadRegistry: async () => registry,
    createClient: () => ({ request: async () => '0x2105', stats: () => ({ requests: 1 }) }),
    makeExecutionInputsProvider: () => async () => null,
    runScan: async () => { throw new Error('failed at https://user:password@rpc.example/private?token=secret123'); },
  });
  assert.equal(await main(['scan', '--config', 'config.json'], capture), 1);
  const raw = JSON.stringify(await records(join(cwd, 'data'))) + capture.output().err;
  assert(!raw.includes('password'));
  assert(!raw.includes('secret123'));
  assert.equal((await records(join(cwd, 'data'))).filter(x => x.kind === 'run').length, 1);
});
