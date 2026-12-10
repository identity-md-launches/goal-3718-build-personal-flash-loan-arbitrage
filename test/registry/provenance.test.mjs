import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import base from '../../src/registry/base.json' with { type: 'json' };
import tokens from '../../evidence/tokens.json' with { type: 'json' };
import morpho from '../../evidence/morpho.json' with { type: 'json' };
import chain from '../../evidence/chain.json' with { type: 'json' };
import uniswap from '../../evidence/uniswap-v3.json' with { type: 'json' };
import slipstream from '../../evidence/slipstream.json' with { type: 'json' };
import { loadRegistry } from '../../src/registry/index.mjs';
import * as uniAdapter from '../../src/adapters/uniswapV3.mjs';
import * as slipAdapter from '../../src/adapters/slipstream.mjs';

const basePath = new URL('../../src/registry/base.json', import.meta.url);
const captures = new Map([
  ['evidence/tokens.json', tokens],
  ['evidence/morpho.json', morpho],
  ['evidence/chain.json', chain],
  ['evidence/uniswap-v3.json', uniswap],
  ['evidence/slipstream.json', slipstream],
]);

function entries(selection) {
  return [
    ...Object.values(selection.tokens),
    ...Object.values(selection.venues).flatMap((venue) => Object.values(venue)),
    selection.morpho, selection.feeOracle, selection.multicall,
    ...selection.pools,
  ];
}

async function selected(t, edit) {
  const config = structuredClone(base);
  edit(config);
  const scratch = new URL('../scratch/', import.meta.url);
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(join(fileURLToPath(scratch), 'registry-provenance-'));
  const path = join(dir, 'base.json');
  await writeFile(path, JSON.stringify(config));
  return loadRegistry(path);
}

test('every configured and exported entry resolves to its own committed Base capture block', async () => {
  const registry = await loadRegistry(basePath);
  const configured = entries(base);
  const exported = entries(registry);
  assert.equal(configured.length, 14);
  assert.equal(exported.length, configured.length);
  for (const [index, entry] of exported.entries()) {
    const { capture, block } = entry.provenance;
    const evidence = captures.get(capture);
    assert.ok(evidence, `entry ${index}: unknown capture`);
    assert.equal(evidence.chainId, 8453);
    assert.ok(entry.evidenceRefs.includes(capture));
    assert.deepEqual(block, { number: String(evidence.block.number), hash: evidence.block.hash });
    assert.deepEqual(configured[index].provenance, entry.provenance);
  }
  assert.deepEqual(registry.verificationBlock, {
    number: BigInt(uniswap.block.number), hash: uniswap.block.hash,
  });
  assert.notEqual(registry.tokens.WETH.provenance.block.hash, registry.verificationBlock.hash);
  assert.notEqual(registry.pools[2].provenance.block.hash, registry.pools[0].provenance.block.hash);
  assert.ok(registry.venues.uniswapV3.factory.evidenceRefs.includes(
    'https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments'));
});

test('older owner registry entries without explicit pins still export the actual capture pins', async (t) => {
  const registry = await selected(t, (config) => {
    for (const entry of entries(config)) delete entry.provenance;
  });
  for (const entry of entries(registry)) {
    assert.deepEqual(entry.provenance.block, {
      number: String(captures.get(entry.provenance.capture).block.number),
      hash: captures.get(entry.provenance.capture).block.hash,
    });
  }
});

for (const [label, edit] of [
  ['token capture path', (config) => { config.tokens.WETH.provenance.capture = 'evidence/uniswap-v3.json'; }],
  ['Morpho block number', (config) => { config.morpho.provenance.block.number = '68537798'; }],
  ['chain block hash', (config) => { config.feeOracle.provenance.block.hash = uniswap.block.hash; }],
  ['Uniswap venue block hash', (config) => { config.venues.uniswapV3.quoter.provenance.block.hash = slipstream.block.hash; }],
  ['Slipstream pool block number', (config) => { config.pools[2].provenance.block.number = String(uniswap.block.number); }],
  ['pool capture reference', (config) => { config.pools[0].evidenceRefs = [config.pools[0].evidenceRefs[1]]; }],
]) {
  test(`rejects mismatched ${label}`, async (t) => {
    await assert.rejects(selected(t, edit), /Invalid registry/);
  });
}

test('four retained one-leg quotes replay with their own venue keys and separate capture pins', async () => {
  const registry = await loadRegistry(basePath);
  for (const [venue, capture, adapter, key] of [
    ['uniswapV3', uniswap, uniAdapter, 'fee'],
    ['slipstream', slipstream, slipAdapter, 'tickSpacing'],
  ]) {
    for (const vector of capture.quotes) {
      const pool = registry.pools.find((entry) => entry.address === vector.pool.toLowerCase());
      assert.equal(pool.venue, venue);
      assert.equal(pool.provenance.capture, `evidence/${venue === 'uniswapV3' ? 'uniswap-v3' : 'slipstream'}.json`);
      assert.deepEqual(pool.provenance.block, {
        number: String(capture.block.number), hash: capture.block.hash,
      });
      const params = vector.params ?? vector.args[0];
      assert.equal(pool[key], params[key]);
      const built = adapter.buildQuoteCall({
        quoter: registry.venues[venue].quoter.address,
        tokenIn: params.tokenIn,
        tokenOut: params.tokenOut,
        amountIn: BigInt(params.amountIn),
        [key]: pool[key],
      });
      assert.deepEqual(built, { to: vector.to.toLowerCase(), data: vector.calldata });
      const result = adapter.decodeQuote(vector.returnData ?? vector.rawReturnData);
      const expected = vector.decoded ?? vector.result;
      assert.deepEqual(result, {
        amountOut: BigInt(expected.amountOut),
        sqrtPriceX96After: BigInt(expected.sqrtPriceX96After),
        initializedTicksCrossed: expected.initializedTicksCrossed,
        quoterGasEstimate: BigInt(expected.gasEstimate),
      });
      if (venue === 'uniswapV3') {
        assert.equal(vector.blockNumber, capture.block.number);
        assert.equal(vector.blockTag.blockHash, capture.block.hash);
      } else {
        assert.equal(vector.blockTag, undefined);
        assert.equal(Object.hasOwn(pool, 'fee'), false);
      }
    }
  }
  assert.notEqual(uniswap.block.hash, slipstream.block.hash);
});
