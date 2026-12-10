import factoryAbi from '../../evidence/abi/uniswap-v3/UniswapV3Factory.json' with { type: 'json' };
import quoterAbi from '../../evidence/abi/uniswap-v3/QuoterV2.json' with { type: 'json' };
import { abiFunction, poolAddress, swapQuote } from './call.mjs';

const getPool = abiFunction(factoryAbi, 'getPool');
const quoteExactInputSingle = abiFunction(quoterAbi, 'quoteExactInputSingle');

export function buildGetPoolCall({ factory, tokenA, tokenB, fee }) {
  return getPool.build(factory, [tokenA, tokenB, fee]);
}

export function decodeGetPool(result) {
  return poolAddress(getPool.decode(result));
}

export function buildQuoteCall({ quoter, tokenIn, tokenOut, fee, amountIn, sqrtPriceLimitX96 = 0n }) {
  return quoteExactInputSingle.build(quoter, [[tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96]]);
}

export function decodeQuote(result) {
  return swapQuote(quoteExactInputSingle.decode(result));
}
