import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../../src/store/index.mjs';
import { enumerateRoutes, runScan } from '../../src/scan.mjs';
import { decodeCall, encodeParameters, selector } from '../../src/codec/index.mjs';
import { installPeerFixtures, signatures } from './peer-fixtures.mjs';
import { registry, weth, usdc, cbBTC, a, b, c, d, e } from './registry-fixture.mjs';

installPeerFixtures();

const hash = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const timestamp = 1796897935;
const block = (number, override = {}) => ({ number, hash: hash(number), timestamp, baseFeePerGas: 7, ...override });
const rpcBlock = header => ({
  ...header, number: `0x${BigInt(header.number).toString(16)}`,
  timestamp: `0x${BigInt(header.timestamp).toString(16)}`,
  baseFeePerGas: `0x${BigInt(header.baseFeePerGas).toString(16)}`, parentHash: hash(BigInt(header.number) - 1n),
});
const encodeQuote = amount => encodeParameters(['uint256', 'uint160', 'uint32', 'uint256'], [amount, 1n, 0n, 101n]);
const jsonRecord = row => JSON.parse(JSON.stringify(row, (_, value) => typeof value === 'bigint' ? String(value) : value));

function environment({ history = [], head = block(100), headers = new Map(), liquidity = 15n, inputs = true,
  pools = [a, b], sizes = [10n, 20n], clock = () => timestamp, max = 120, chainId = '0x2105',
  append, rpcHook, finalAmount = 20n, margin = 1n } = {}) {
  let attempts = 0;
  const swaps = [];
  const settings = {
    loanSizesWei: sizes, maxRequestsPerRun: max, maxAttempts: 1, requestTimeoutMs: 1000,
    maxSnapshotAgeSeconds: 30, recheckBlockOffsets: [1, 3], rpcNanoUsdPerRequest: 2n,
    minNetMarginWei: margin,
  };
  const ctx = {
    registry: { ...registry, pools }, settings,
    now: () => new Date(clock() * 1000),
    readRecords: async function* () { yield* history; },
    append: append ?? (async row => history.push(jsonRecord(row))),
    getAttemptCount: () => attempts,
    getExecutionInputs: inputs ? async ({ snapshot, firstQuote, secondQuote }) => {
      assert(firstQuote.amountOut > 0n);
      assert.equal(secondQuote.amountOut, finalAmount);
      return { gas: { gasUsed: 2n, source: 'forkTransaction', sourceBlockHash: snapshot.hash }, tx: { data: '0x' } };
    } : undefined,
    async request(method, params) {
      attempts++;
      const override = rpcHook?.(method, params, attempts);
      if (override !== undefined) return override;
      if (method === 'eth_chainId') return chainId;
      if (method === 'eth_getBlockByNumber') {
        assert.equal(params[1], false);
        if (params[0] === 'latest') return rpcBlock(head);
        return rpcBlock(headers.get(Number(params[0])) ?? (Number(params[0]) === Number(head.number) ? head : block(Number(params[0]))));
      }
      assert.equal(method, 'eth_call');
      const [call, pin] = params;
      assert.deepEqual(pin, { blockHash: head.hash.toLowerCase(), requireCanonical: true });
      const sig = call.data.slice(0, 10);
      if (call.to === weth) {
        assert.equal(decodeCall(signatures.balance, call.data)[0].toLowerCase(), registry.morpho.address);
        return encodeParameters(['uint256'], [liquidity]);
      }
      if (call.to === registry.feeOracle.address) {
        assert(['getL1Fee(bytes)', 'getOperatorFee(uint256)'].some(signature => sig === selector(signature)));
        return encodeParameters(['uint256'], [1n]);
      }
      for (const [venue, [factory, quote]] of Object.entries(signatures).slice(0, 2)) {
        const deployment = registry.venues[venue];
        if (sig === selector(factory)) {
          assert.equal(call.to, deployment.factory.address);
          const [token0, token1, key] = decodeCall(factory, call.data);
          const found = pools.find(pool => pool.venue === venue && pool.token0 === token0.toLowerCase() &&
            pool.token1 === token1.toLowerCase() && BigInt(pool.fee ?? pool.tickSpacing) === key);
          return encodeParameters(['address'], [found.address]);
        }
        if (sig === selector(quote)) {
          assert.equal(call.to, deployment.quoter.address);
          const [[tokenIn, tokenOut, amountIn, key, limit]] = decodeCall(quote, call.data);
          assert.equal(limit, 0n);
          swaps.push({ venue, tokenIn: tokenIn.toLowerCase(), tokenOut: tokenOut.toLowerCase(), amountIn, key });
          return encodeQuote(tokenIn.toLowerCase() === weth ? 7n : finalAmount);
        }
      }
      assert.fail('Unexpected call');
    },
  };
  return { ctx, history, swaps, all: kind => history.filter(row => row.kind === kind) };
}

test('enumerates ordered distinct pools by pair, including same-venue routes', () => {
  const routes = enumerateRoutes({ ...registry, pools: [a, { ...a, address: a.address.toUpperCase() }, b, c, d, e] });
  assert.equal(routes.length, 8);
  assert(routes.every(route => route.firstPool.address !== route.secondPool.address));
  assert.equal(routes.filter(route => route.intermediateToken === cbBTC).length, 2);
});

test('chains exact amounts in both venue orders, checks live liquidity and subtracts costs once', async () => {
  const { ctx, swaps, all } = environment();
  const run = await runScan(ctx);
  assert.equal(run.status, 'ok');
  assert.equal(run.qualifiedCount, 2);
  assert.equal(run.quoteCount, 4);
  assert.equal(run.rpcSpendNanoUsd, BigInt(run.rpcAttempts) * 2n);
  assert.deepEqual(run.snapshot, { ...block(100), number: 100n, timestamp: BigInt(timestamp), baseFeePerGas: 7n, parentHash: hash(99) });
  assert.deepEqual(swaps.map(swap => [swap.venue, swap.amountIn, swap.tokenIn]), [
    ['uniswapV3', 10n, weth], ['slipstream', 7n, usdc],
    ['slipstream', 10n, weth], ['uniswapV3', 7n, usdc],
  ]);
  assert.deepEqual(all('quote').map(row => row.netWei), ['6', '6', null, null]);
  assert.match(all('quote')[2].error, /liquidity/);
  assert.equal(all('quote')[0].cost.loanFeeWei, '0');
});

test('keeps negative, below-margin and incompletely costed observations', async () => {
  for (const [options, expected] of [
    [{ finalAmount: 9n }, { gross: '-1', net: null, reason: /gross/i }],
    [{ finalAmount: 13n }, { gross: '3', net: '-1', reason: /nonpositive/ }],
    [{ margin: 7n }, { gross: '10', net: '6', reason: /margin/ }],
    [{ inputs: false }, { gross: '10', net: null, reason: /incomplete/ }],
  ]) {
    const { ctx, all } = environment({ sizes: [10n], ...options });
    await runScan(ctx);
    for (const row of all('quote')) {
      assert.equal(row.grossDeltaWei, expected.gross);
      assert.equal(row.netWei, expected.net);
      assert.equal(row.qualifies, false);
      assert.match(row.error, expected.reason);
    }
    assert.equal(all('quote').length, 2);
  }
});

test('discards stale, future, reorged and wrong-chain snapshots', async () => {
  let thisTime = timestamp;
  for (const [options, reason] of [
    [{ clock: () => timestamp + 31 }, /stale/],
    [{ clock: () => timestamp - 3 }, /future/],
    [{ headers: new Map([[100, block(100, { hash: hash(42) })]]) }, /canonical/],
    [{ chainId: '0x1' }, /8453/],
    [{ clock() { return thisTime; }, rpcHook(method, [tag]) {
      if (method === 'eth_getBlockByNumber' && tag === '0x64') thisTime += 31;
    } }, /stale/],
  ]) {
    const { ctx, all } = environment(options);
    const run = await runScan(ctx);
    assert.equal(run.status, 'failed');
    assert.equal(run.snapshot, null);
    assert.match(run.errors.join(' '), reason);
    assert.equal(all('quote').length, 0);
  }
});

test('rejects unsupported EIP-1898 and avoids persisting raw provider errors', async () => {
  const { ctx, all } = environment({
    rpcHook(method) {
      if (method === 'eth_call') throw new Error('Unsupported blockHash at https://rpc.example/secret');
    },
  });
  const run = await runScan(ctx);
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.errors, ['eth_call failed']);
  assert.equal(all('quote').length, 0);
});

test('retains failed factory observations and makes no swaps', async () => {
  const { ctx, all, swaps } = environment({
    rpcHook(method, [call]) {
      if (method === 'eth_call' && call.data.startsWith(selector(signatures.uniswapV3[0]))) {
        return encodeParameters(['address'], [b.address]);
      }
    },
  });
  assert.equal((await runScan(ctx)).status, 'partial');
  assert.equal(swaps.length, 0);
  assert.match(all('quote')[0].error, /factory resolution/);
});

test('groups connected alternatives across routes and sizes and caches directional quotes', async () => {
  const { ctx, all, swaps } = environment({ pools: [a, b, c, d, e], sizes: [10n, 12n] });
  await runScan(ctx);
  const rows = all('quote');
  assert.equal(rows.length, 16);
  assert.equal(new Set(rows.filter(row => row.intermediateToken === usdc).map(row => row.exclusiveGroupId)).size, 1);
  assert.equal(new Set(rows.map(row => row.exclusiveGroupId)).size, 2);
  assert.equal(swaps.length, 15);
});

test('resumes later rechecks from decimal-string journal rows and deduplicates repeated heads', async () => {
  const history = [];
  const first = environment({ history, head: block('0x64'), sizes: [10n] });
  assert.equal((await runScan(first.ctx)).qualifiedCount, 2);
  assert.equal((await runScan(environment({ history }).ctx)).recheckCount, 0);
  const later = environment({ history, head: block(104), sizes: [10n] });
  assert.equal((await runScan(later.ctx)).recheckCount, 2);
  const original = first.all('quote')[0];
  const checks = () => first.all('delayed_recheck').filter(row => row.originalQuoteId === original.id);
  assert.deepEqual(checks().map(row => [row.targetBlock, row.snapshot.number, row.outcome]), [['101', '104', 'qualified']]);
  assert.equal((await runScan(environment({ history, head: block(104), sizes: [10n] }).ctx)).recheckCount, 0);
  await runScan(environment({ history, head: block(106), sizes: [10n] }).ctx);
  assert.deepEqual(checks().map(row => [row.targetBlock, row.snapshot.number]), [['101', '104'], ['103', '106']]);
});

test('detects an orphaned original and stops its later rechecks', async () => {
  const initial = environment({ sizes: [10n] });
  await runScan(initial.ctx);
  const history = initial.history;
  const headers = new Map([[100, block(100, { hash: hash(42) })]]);
  await runScan(environment({ history, head: block(101), headers, sizes: [10n] }).ctx);
  const originalIds = new Set(initial.all('quote').filter(row => row.snapshot.number === '100').map(row => row.id));
  const originalChecks = () => initial.all('delayed_recheck').filter(row => originalIds.has(row.originalQuoteId));
  assert.deepEqual(originalChecks().map(row => row.outcome), ['orphaned', 'orphaned']);
  await runScan(environment({ history, head: block(103), headers, sizes: [10n] }).ctx);
  assert.equal(originalChecks().length, 2);
});

test('reserves final canonical verification and resumes after an interrupted append', async () => {
  const bounded = environment({ max: 10 });
  const run = await runScan(bounded.ctx);
  assert.equal(run.status, 'partial');
  assert.equal(run.rpcAttempts, 10);
  assert.equal(run.quoteCount, 1);
  const history = [];
  let writes = 0;
  const interrupted = environment({
    history, append: async row => {
      if (++writes === 2) throw new Error('interrupted');
      history.push(jsonRecord(row));
    },
  });
  await assert.rejects(runScan(interrupted.ctx), /interrupted/);
  const resumed = await runScan(environment({ history }).ctx);
  assert.equal(resumed.quoteCount, 3);
  assert.equal(new Set(interrupted.all('quote').map(row => row.id)).size, 4);
});

test('reopens the foundation store after a partially written recheck batch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'flashscan-resume-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const connect = (number, interrupt = false) => {
    const { ctx } = environment({ head: block(number), sizes: [10n] });
    const store = openStore(dir, { now: ctx.now });
    let count = 0;
    ctx.runId = store.runId;
    ctx.readRecords = () => store.read();
    ctx.append = async row => {
      if (interrupt && ++count === 2) throw new Error('interrupted rechecks');
      return store.append(row.kind, row);
    };
    return { ctx, store };
  };

  await runScan(connect(100).ctx);
  await assert.rejects(runScan(connect(104, true).ctx), /interrupted rechecks/);
  const retry = connect(104);
  assert.equal((await runScan(retry.ctx)).recheckCount, 1);
  const checks = await Array.fromAsync(retry.store.read({ kind: 'delayed_recheck' }));
  assert.equal(checks.length, 2);
  assert.equal(new Set(checks.map(row => row.originalQuoteId)).size, 2);
  assert(checks.every(row => row.offsetBlocks === 1 && row.snapshot.number === '104'));
  await runScan(connect(106).ctx);
  const later = await Array.fromAsync(retry.store.read({ kind: 'delayed_recheck' }));
  for (const original of checks) {
    const matching = later.filter(row => row.originalQuoteId === original.originalQuoteId);
    assert.deepEqual(matching.map(row => [row.offsetBlocks, row.snapshot.number]), [[1, '104'], [3, '106']]);
  }
});

test('stops publication when the clock advances between journal writes', async () => {
  let clock = timestamp;
  const history = [];
  const { ctx } = environment({
    history, clock: () => clock, append: async row => {
      history.push(jsonRecord(row));
      if (row.kind === 'quote') clock = timestamp + 31;
    },
  });
  const run = await runScan(ctx);
  assert.equal(run.status, 'partial');
  assert.equal(run.quoteCount, 1);
  assert.match(run.errors.join(' '), /stale/);
  assert.deepEqual(history.map(row => row.kind), ['quote', 'run']);
});
