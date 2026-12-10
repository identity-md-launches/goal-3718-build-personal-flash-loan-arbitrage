import factoryAbi from '../../evidence/abi/slipstream/factory.json' with { type: 'json' };
import quoterAbi from '../../evidence/abi/slipstream/quoter.json' with { type: 'json' };
import { abiFunction, poolAddress, swapQuote } from './call.mjs';

const getPool = abiFunction(factoryAbi, 'getPool');
const quoteExactInputSingle = abiFunction(quoterAbi, 'quoteExactInputSingle');

export function buildGetPoolCall({ factory, tokenA, tokenB, tickSpacing }) {
  return getPool.build(factory, [tokenA, tokenB, tickSpacing]);
}

export function decodeGetPool(result) {
  return poolAddress(getPool.decode(result));
}

export function buildQuoteCall({ quoter, tokenIn, tokenOut, tickSpacing, amountIn, sqrtPriceLimitX96 = 0n }) {
  return quoteExactInputSingle.build(quoter, [[tokenIn, tokenOut, amountIn, tickSpacing, sqrtPriceLimitX96]]);
}

export function decodeQuote(result) {
  return swapQuote(quoteExactInputSingle.decode(result));
}
