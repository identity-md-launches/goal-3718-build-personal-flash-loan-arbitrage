import assert from 'node:assert/strict';
import test from 'node:test';
import uniswap from '../../evidence/uniswap-v3.json' with { type: 'json' };
import slipstream from '../../evidence/slipstream.json' with { type: 'json' };
import morpho from '../../evidence/morpho.json' with { type: 'json' };
import chain from '../../evidence/chain.json' with { type: 'json' };
import { decodeCall } from '../../src/codec/index.mjs';
import { loadRegistry } from '../../src/registry/index.mjs';
import * as uni from '../../src/adapters/uniswapV3.mjs';
import * as slip from '../../src/adapters/slipstream.mjs';
import * as lender from '../../src/adapters/morpho.mjs';
import * as oracle from '../../src/adapters/feeOracle.mjs';
import * as multicall from '../../src/adapters/multicall.mjs';

const registry = await loadRegistry(new URL('../../src/registry/base.json', import.meta.url));
const word = (value) => BigInt(value).toString(16).padStart(64, '0');
const words = (...values) => '0x' + values.map(word).join('');

const venues = [
  {
    capture: uniswap,
    venue: 'uniswapV3',
    adapter: uni,
    key: 'fee',
    factorySignature: 'getPool(address,address,uint24)',
    factorySelector: '0x1698ee82',
  },
  {
    capture: slipstream,
    venue: 'slipstream',
    adapter: slip,
    key: 'tickSpacing',
    factorySignature: 'getPool(address,address,int24)',
    factorySelector: '0x28af8d0b',
  },
];

for (const { capture, venue, adapter, key, factorySignature, factorySelector } of venues) {
  for (const vector of capture.quotes) {
    test(`replays ${venue} factory lookup and saved quote for ${vector.pool}`, () => {
      const pool = registry.pools.find(({ address }) => address === vector.pool.toLowerCase());
      const { factory, quoter } = registry.venues[venue];
      const tokenA = pool.token0;
      const tokenB = pool.token1;
      const lookup = (capture.getPoolReads ?? capture.pools.find((entry) => entry.address === vector.pool).reads)
        .find((read) => read.call === factorySignature && read.result?.toLowerCase() === pool.address);
      const getPool = adapter.buildGetPoolCall({ factory: factory.address, tokenA, tokenB, [key]: pool[key] });
      assert.equal(getPool.to, lookup.to.toLowerCase());
      assert.equal(getPool.data, lookup.calldata ?? factorySelector + words(tokenA, tokenB, pool[key]).slice(2));
      assert.equal(adapter.decodeGetPool(words(lookup.result)), pool.address);
      assert.equal(adapter.decodeGetPool(words(0)), null);

      const { tokenIn, tokenOut, amountIn } = vector.params ?? vector.args[0];
      const quoteCall = adapter.buildQuoteCall({
        quoter: quoter.address, tokenIn, tokenOut, amountIn: BigInt(amountIn), [key]: pool[key],
      });
      assert.deepEqual(quoteCall, { to: vector.to.toLowerCase(), data: vector.calldata });
      const expected = vector.decoded ?? vector.result;
      assert.deepEqual(adapter.decodeQuote(vector.returnData ?? vector.rawReturnData), {
        amountOut: BigInt(expected.amountOut),
        sqrtPriceX96After: BigInt(expected.sqrtPriceX96After),
        initializedTicksCrossed: expected.initializedTicksCrossed,
        quoterGasEstimate: BigInt(expected.gasEstimate),
      });
    });
  }
}

test('cross-venue calldata and tampered selectors fail signature verification', () => {
  const uniQuote = uniswap.quotes[0];
  const slipQuote = slipstream.quotes[0];
  assert.throws(() => decodeCall(uniQuote.call, slipQuote.calldata), /selector/);
  assert.throws(() => decodeCall(slipQuote.call, uniQuote.calldata), /selector/);
  assert.throws(() => decodeCall(uniQuote.call, '0xdeadbeef' + uniQuote.calldata.slice(10)), /selector/);
  assert.throws(() => decodeCall(venues[0].factorySignature,
    venues[1].factorySelector + words(registry.tokens.WETH.address, registry.tokens.USDC.address, 100).slice(2)),
  /selector/);
});

test('builders encode an explicit price limit and distinguish a signed spacing word from a fee', () => {
  const { WETH, USDC } = registry.tokens;
  const args = { tokenIn: WETH.address, tokenOut: USDC.address, amountIn: 123n, sqrtPriceLimitX96: 456n };
  const slipCall = slip.buildQuoteCall({ ...args, quoter: registry.venues.slipstream.quoter.address, tickSpacing: -1 });
  assert.equal(slipCall.data.slice(-128), 'f'.repeat(64) + word(456));
  assert.throws(() => slip.buildQuoteCall({ ...args, quoter: slipCall.to, tickSpacing: 2 ** 23 }), /int24/);
  const quoter = registry.venues.uniswapV3.quoter.address;
  const uniCall = uni.buildQuoteCall({ ...args, quoter, fee: 100 });
  assert.equal(uniCall.data.slice(-128), word(100) + word(456));
  assert.throws(() => uni.buildQuoteCall({ ...args, quoter, fee: -1 }), /uint24/);
});

test('quote and factory decoders reject malformed payloads', () => {
  for (const { adapter } of venues) {
    for (const result of ['0x', null, '0x1', '0xzz', words(1, 2, 3), words(1, 2, 3, 4, 5),
      words(1, 2n ** 160n, 3, 4), words(1, 2, 2n ** 32n, 4)]) {
      assert.throws(() => adapter.decodeQuote(result));
    }
    for (const result of ['0x', '0x08c379a0', words(1, 2), words(1n << 160n)]) {
      assert.throws(() => adapter.decodeGetPool(result));
    }
  }
});

test('replays the captured WETH balanceOf(Morpho) read', () => {
  const entry = morpho.entries.find(({ name }) => name === 'Morpho Blue');
  const read = entry.reads.find(({ call }) => call === 'balanceOf(address)');
  const call = lender.buildLiquidityCall({ morpho: registry.morpho.address, weth: registry.tokens.WETH.address });
  assert.deepEqual(call, { to: read.to.toLowerCase(), data: read.rpcParams[0].data });
  assert.equal(lender.decodeLiquidity(read.rawResult), BigInt(entry.flashLiquidityWei));
  assert.equal(lender.decodeLiquidity(words(0)), 0n);
  assert.throws(() => lender.decodeLiquidity('0x'));
});

test('oracle adapters use captured ABI signatures and preserve a valid zero fee', () => {
  const args = { oracle: registry.feeOracle.address };
  const { bytesHex, getL1Fee_wei } = chain.pinnedReads.sampleTx;
  const l1 = oracle.buildL1FeeCall({ ...args, unsignedTx: bytesHex });
  assert.equal(l1.to, args.oracle);
  assert.equal(l1.data, '0x49948e0e' + word(32) + word(600) + bytesHex.slice(2) + '00'.repeat(8));
  assert.deepEqual(oracle.buildOperatorFeeCall({ ...args, gasUsed: 200000n }),
    { to: args.oracle, data: '0x275aedd2' + word(200000) });
  // The oracle capture stores decoded values. Reconstruct ABI words for this unit test.
  assert.equal(oracle.decodeL1Fee(words(getL1Fee_wei)), 994930320n);
  assert.equal(oracle.decodeOperatorFee(words(chain.pinnedReads.operatorFee.getOperatorFee_200000gas_wei)), 0n);
  for (const decode of [oracle.decodeL1Fee, oracle.decodeOperatorFee]) {
    assert.throws(() => decode('0x'));
    assert.throws(() => decode(words(0, 0)));
  }
});

test('Multicall3 preserves caller order, failure flags and exact return bytes', () => {
  const calls = [
    { ...lender.buildLiquidityCall({ morpho: registry.morpho.address, weth: registry.tokens.WETH.address }), allowFailure: false },
    { ...oracle.buildOperatorFeeCall({ oracle: registry.feeOracle.address, gasUsed: 200000n }), allowFailure: true },
  ];
  const call = multicall.buildAggregate3Call({ multicall: registry.multicall.address, calls });
  const expectedSelector = chain.entries.find(({ name }) => name === 'Multicall3').aggregate3Selector;
  assert.equal(call.to, registry.multicall.address);
  assert.equal(call.data.slice(0, 10), expectedSelector);
  const [tuples] = decodeCall('aggregate3((address,bool,bytes)[])', call.data);
  assert.deepEqual(tuples.map(([to, allowFailure, data]) => ({ to: to.toLowerCase(), allowFailure, data })), calls);

  // Synthetic ABI fixture with an empty success payload and one failure.
  const result = words(32, 2, 64, 160, 1, 64, 0, 0, 64, 4) + '08c379a0'.padEnd(64, '0');
  assert.deepEqual(multicall.decodeAggregate3(result), [
    { success: true, returnData: '0x' },
    { success: false, returnData: '0x08c379a0' },
  ]);
  assert.deepEqual(multicall.decodeAggregate3(words(32, 0)), []);
  assert.throws(() => multicall.decodeAggregate3(result.slice(0, -2) + 'ff')); // dirty padding
  assert.throws(() => multicall.decodeAggregate3(result + word(0))); // trailing data
  assert.throws(() => multicall.decodeAggregate3(words(64, 0, 0))); // noncanonical offset
  assert.throws(() => multicall.decodeAggregate3(words(32, 1, 32, 2, 64, 0))); // invalid bool
  assert.throws(() => multicall.decodeAggregate3(words(32, 1, 32, 0, 64, 1))); // missing data
  assert.throws(() => multicall.decodeAggregate3('0x'));
});
