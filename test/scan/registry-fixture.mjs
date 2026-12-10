// Evidence-derived subset for scanner tests and the read-only smoke probe.
import { readFile } from 'node:fs/promises';

const readEvidence = async name => JSON.parse(await readFile(new URL(`../../evidence/${name}.json`, import.meta.url)));
const [tokens, morpho, uni, slip, chain] = await Promise.all(
  ['tokens', 'morpho', 'uniswap-v3', 'slipstream', 'chain'].map(readEvidence),
);
const address = (entry) => entry.address.toLowerCase();
const find = (evidence, name) => [...evidence.entries, ...(evidence.pools ?? [])].find(entry => entry.name === name);
const weth = address(find(tokens, 'WETH'));
const usdc = address(find(tokens, 'USDC'));
const cbBTC = address(find(tokens, 'cbBTC'));
const uniPool = uni.getPoolReads.find(entry => entry.args[1].toLowerCase() === usdc && entry.args[2] === 100)
  .result.toLowerCase();
const slipPool = address(find(slip, 'WETH/USDC CL100'));
const pool = (address, venue, token1, key) => ({
  address, venue, token0: weth, token1, ...key,
});
const a = pool(uniPool, 'uniswapV3', usdc, { fee: 100 });
const b = pool(slipPool, 'slipstream', usdc, { tickSpacing: 100 });
const c = pool(address(find(slip, 'WETH/USDC CL50')), 'slipstream', usdc, { tickSpacing: 50 });
const d = pool(address(find(slip, 'WETH/cbBTC CL100')), 'slipstream', cbBTC, { tickSpacing: 100 });
const e = pool(address(find(slip, 'WETH/cbBTC CL10')), 'slipstream', cbBTC, { tickSpacing: 10 });
export const registry = {
  chainId: 8453,
  pools: [a, b],
  tokens: { WETH: { address: weth }, USDC: { address: usdc }, cbBTC: { address: cbBTC } },
  morpho: { address: address(morpho.entries[0]), wethFlashLoanFeeBps: 0 },
  feeOracle: { address: address(chain.entries[0]) },
  venues: {
    uniswapV3: { factory: uni.entries[0], quoter: find(uni, 'QuoterV2') },
    slipstream: {
      factory: slip.entries.find(entry => entry.address.toLowerCase() ===
        find(slip, 'WETH/USDC CL100').reads[0].to.toLowerCase()),
      quoter: find(slip, 'Initial QuoterV2'),
    },
  },
};

export { weth, usdc, cbBTC, a, b, c, d, e };
