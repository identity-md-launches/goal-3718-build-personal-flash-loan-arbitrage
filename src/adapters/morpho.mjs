import { abiFunction } from './call.mjs';

// The pinned Morpho liquidity read calls ERC-20 balanceOf on canonical WETH.
const balanceOf = abiFunction([{
  type: 'function',
  name: 'balanceOf',
  inputs: [{ type: 'address' }],
  outputs: [{ type: 'uint256' }],
}], 'balanceOf');

export function buildLiquidityCall({ morpho, weth }) {
  return balanceOf.build(weth, [morpho]);
}

export function decodeLiquidity(result) {
  return balanceOf.decode(result)[0];
}
