// Test-only stand-ins for peer modules in the parallel implementation wave.
import { registerHooks } from 'node:module';
import { decodeResult, encodeCall } from '../../src/codec/index.mjs';

export const signatures = {
  uniswapV3: ['getPool(address,address,uint24)', 'quoteExactInputSingle((address,address,uint256,uint24,uint160))'],
  slipstream: ['getPool(address,address,int24)', 'quoteExactInputSingle((address,address,uint256,int24,uint160))'],
  balance: 'balanceOf(address)',
};

const resultTypes = ['uint256', 'uint160', 'uint32', 'uint256'];
export const adapters = Object.fromEntries(['uniswapV3', 'slipstream'].map(venue => {
  const [getPool, quote] = signatures[venue];
  return [venue, {
    buildGetPoolCall: ({ factory, tokenA, tokenB, fee, tickSpacing }) => ({
      to: factory, data: encodeCall(getPool, [tokenA, tokenB, fee ?? tickSpacing]),
    }),
    decodeGetPool: result => {
      const [address] = decodeResult(['address'], result);
      return BigInt(address) === 0n ? null : address.toLowerCase();
    },
    buildQuoteCall: ({ quoter, tokenIn, tokenOut, amountIn, fee, tickSpacing }) => ({
      to: quoter, data: encodeCall(quote, [[tokenIn, tokenOut, amountIn, fee ?? tickSpacing, 0n]]),
    }),
    decodeQuote: result => {
      const [amountOut, sqrtPriceX96After, ticks, quoterGasEstimate] = decodeResult(resultTypes, result);
      return { amountOut, sqrtPriceX96After, initializedTicksCrossed: Number(ticks), quoterGasEstimate };
    },
  }];
}));

export function buildLiquidityCall({ weth, morpho }) {
  return { to: weth, data: encodeCall(signatures.balance, [morpho]) };
}
export const decodeLiquidity = result => decodeResult(['uint256'], result)[0];

export async function estimateCost({ ethCall, registry, loanFeeWei, gas, tx }) {
  if (!gas || !tx) return { incomplete: true, totalCostWei: null, missing: ['fixture execution inputs'] };
  const [l1FeeWei] = decodeResult(['uint256'], await ethCall({
    to: registry.feeOracle.address, data: encodeCall('getL1Fee(bytes)', [tx.data]),
  }));
  const [operatorFeeWei] = decodeResult(['uint256'], await ethCall({
    to: registry.feeOracle.address, data: encodeCall('getOperatorFee(uint256)', [gas.gasUsed]),
  }));
  return {
    incomplete: false, totalCostWei: loanFeeWei + l1FeeWei + operatorFeeWei + gas.gasUsed,
    loanFeeWei, l1FeeWei, operatorFeeWei,
  };
}

export function installPeerFixtures() {
  const wrappers = {
    uniswapV3: 'export const {buildGetPoolCall, decodeGetPool, buildQuoteCall, decodeQuote} = adapters.uniswapV3;',
    slipstream: 'export const {buildGetPoolCall, decodeGetPool, buildQuoteCall, decodeQuote} = adapters.slipstream;',
    morpho: 'export {buildLiquidityCall, decodeLiquidity};',
    cost: 'export {estimateCost};',
  };
  return registerHooks({
    resolve(specifier, context, next) {
      const name = /^\.\/(?:adapters\/)?(uniswapV3|slipstream|morpho|cost)\.mjs$/.exec(specifier)?.[1];
      if (!name || !context.parentURL?.endsWith('/src/scan.mjs')) return next(specifier, context);
      const source = `import {adapters, buildLiquidityCall, decodeLiquidity, estimateCost} from '${import.meta.url}';${wrappers[name]}`;
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    },
  });
}
