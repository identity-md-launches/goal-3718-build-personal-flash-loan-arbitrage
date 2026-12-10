import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import base from '../../src/registry/base.json' with { type: 'json' };
import chain from '../../evidence/chain.json' with { type: 'json' };
import uniswap from '../../evidence/uniswap-v3.json' with { type: 'json' };
import slipstream from '../../evidence/slipstream.json' with { type: 'json' };
import tokens from '../../evidence/tokens.json' with { type: 'json' };
import { loadRegistry } from '../../src/registry/index.mjs';

const captureRef = 'evidence/slipstream.json';
const basePath = new URL('../../src/registry/base.json', import.meta.url);

async function loadSelection(t, edit) {
  const selection = structuredClone(base);
  edit(selection);
  const dir = await mkdtemp(fileURLToPath(new URL('./registry-fixture-', import.meta.url)));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, 'registry.json');
  await writeFile(path, JSON.stringify(selection));
  return loadRegistry(path);
}

// These owner selections reuse pinned addresses and keys. Invalid fixtures mutate one field.
function slipVenue(generation) {
  return Object.fromEntries(Object.entries({ factory: 'CLFactory', quoter: 'QuoterV2' }).map(([key, name]) => [
    key,
    {
      address: slipstream.entries.find((entry) => entry.name === `${generation} ${name}`).address,
      evidenceRefs: [captureRef],
    },
  ]));
}

function slipPool({ address, token0, token1, tickSpacing }) {
  return { address, token0, token1, tickSpacing, venue: 'slipstream', evidenceRefs: [captureRef] };
}

test('default registry selects the ranked Uniswap pools and Initial Slipstream CL100 pools', async () => {
  const registry = await loadRegistry(basePath);
  assert.equal(registry.chainId, 8453);
  assert.deepEqual(registry.verificationBlock, {
    number: BigInt(uniswap.block.number),
    hash: uniswap.block.hash,
  });
  assert.deepEqual(registry.pools.map((pool) => pool.address), [
    ...Object.values(uniswap.poolRanking.refPools),
    ...slipstream.quotes.map(({ pool }) => pool),
  ].map((address) => address.toLowerCase()));
  for (const [index, pool] of registry.pools.entries()) {
    assert.equal(pool.token0, registry.tokens.WETH.address);
    assert.ok(pool.evidenceRefs.includes(index < 2 ? 'evidence/uniswap-v3.json' : captureRef));
  }
  for (const token of tokens.entries) {
    assert.equal(registry.tokens[token.name].address, token.address.toLowerCase());
    assert.equal(registry.tokens[token.name].decimals, token.decimals);
    assert.deepEqual(registry.tokens[token.name].evidenceRefs, ['evidence/tokens.json', ...token.sources]);
  }
  assert.equal(registry.morpho.wethFlashLoanFeeBps, 0);
  assert.ok(registry.feeOracle.evidenceRefs.includes('evidence/chain.json'));
  assert.ok(registry.multicall.evidenceRefs.includes('evidence/chain.json'));
});

for (const generation of ['Gauge Caps', 'Gauges V3']) {
  test(`accepts an owner selection using only ${generation} Slipstream pools`, async (t) => {
    const venue = slipVenue(generation);
    const entries = [...slipstream.pools, ...slipstream.skipped].filter((pool) =>
      pool.factory === venue.factory.address && pool.token0.toLowerCase() === base.tokens.WETH.address);
    const registry = await loadSelection(t, (config) => {
      config.multicall = null;
      config.verificationBlock = { number: String(chain.block.number), hash: chain.block.hash };
      config.venues.slipstream = venue;
      config.pools = [...config.pools.slice(0, 2), ...entries.map(slipPool)];
    });
    assert.ok(entries.length > 1);
    assert.equal(registry.multicall, null);
    assert.equal(registry.venues.slipstream.quoter.address, venue.quoter.address.toLowerCase());
    assert.deepEqual(registry.pools.slice(2).map((pool) => pool.address),
      entries.map((pool) => pool.address.toLowerCase()));
  });
}

const invalidSelections = [
  ['wrong chain', /chainId/, (c) => { c.chainId = 1; }],
  ['unknown version', /schemaVersion/, (c) => { c.schemaVersion = 2; }],
  ['mismatched capture block', /number and hash/, (c) => { c.verificationBlock.hash = chain.block.hash; }],
  ['unknown asset', /tokens\.USDC.*address/, (c) => { c.tokens.USDC.address = c.tokens.cbBTC.address; }],
  ['unknown token field', /tokens/, (c) => { c.tokens.DAI = c.tokens.USDC; }],
  ['bad decimals', /decimals/, (c) => { c.tokens.WETH.decimals = 6; }],
  ['missing evidence', /nonempty references/, (c) => { c.pools[0].evidenceRefs = []; }],
  ['unrelated evidence', /sources for this entry/, (c) => { c.pools[0].evidenceRefs = [captureRef]; }],
  ['unknown pool address', /differs from the capture/, (c) => { c.pools[0].address = c.morpho.address; }],
  ['unknown pool venue', /unknown venue/, (c) => { c.pools[0].venue = 'other'; }],
  ['incorrect captured fee', /differs from the capture/, (c) => { c.pools[0].fee = 500; }],
  ['uint24 overflow', /invalid fee/, (c) => { c.pools[0].fee = 2 ** 24; }],
  ['incorrect captured spacing', /differs from the capture/, (c) => { c.pools[2].tickSpacing = 50; }],
  ['int24 overflow', /invalid tickSpacing/, (c) => { c.pools[2].tickSpacing = 2 ** 23; }],
  ['nonpositive spacing', /invalid tickSpacing/, (c) => { c.pools[2].tickSpacing = -1; }],
  ['reversed token order', /onchain token order/, (c) => {
    const pool = c.pools[0];
    [pool.token0, pool.token1] = [pool.token1, pool.token0];
  }],
  ['capture without WETH', /expected a WETH\//, (c) => {
    c.pools[2] = slipPool(slipstream.pools.find(({ name }) => name === 'USDC/cbBTC CL100'));
  }],
  ['duplicate case-insensitive pool address', /duplicate pool/, (c) => {
    const duplicate = { ...c.pools[0], address: '0x' + c.pools[0].address.slice(2).toUpperCase() };
    c.pools.push(duplicate);
  }],
  ['over the pool cap', /up to 20/, (c) => { c.pools = Array(21).fill(c.pools[0]); }],
  ['unknown factory', /unknown factory/, (c) => { c.venues.slipstream.factory.address = c.morpho.address; }],
  ['factory and quoter from different generations', /slipstream\.quoter.*address/, (c) => {
    c.venues.slipstream.quoter = slipVenue('Gauge Caps').quoter;
  }],
  ['pools from different generations', /different generation/, (c) => {
    c.pools.push(slipPool(slipstream.pools.find(({ name }) => name === 'WETH/USDC CL50')));
  }],
  ['unknown oracle', /feeOracle.*address/, (c) => { c.feeOracle.address = c.multicall.address; }],
  ['unknown multicall', /multicall.*address/, (c) => { c.multicall.address = c.feeOracle.address; }],
  ['unsupported loan fee', /zero-fee WETH loan/, (c) => { c.morpho.wethFlashLoanFeeBps = 1; }],
];

for (const [label, expected, edit] of invalidSelections) {
  test(`rejects ${label}`, async (t) => {
    await assert.rejects(loadSelection(t, edit), expected);
  });
}
