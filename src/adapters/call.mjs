import {
  CodecError,
  decodeResult,
  encodeCall,
  encodeParameters,
  isHex,
  normalizeAddress,
} from '../codec/index.mjs';

function parameterType({ type, components }) {
  if (!type.startsWith('tuple')) return type;
  return `(${components.map(parameterType).join(',')})${type.slice('tuple'.length)}`;
}

export function abiFunction(abi, name) {
  const functions = abi.filter((fragment) => fragment.type === 'function' && fragment.name === name);
  if (functions.length !== 1) throw new Error(`Expected one captured ABI fragment for ${name}`);
  const { inputs, outputs } = functions[0];
  const signature = `${name}(${inputs.map(parameterType).join(',')})`;
  const returnTypes = outputs.map(parameterType);

  return {
    build(to, args) {
      return { to: normalizeAddress(to).toLowerCase(), data: encodeCall(signature, args) };
    },
    decode(result) {
      if (!isHex(result)) throw new CodecError(`Invalid hex return data for ${name}`);
      const values = decodeResult(returnTypes, result);
      // The codec permits trailing data and noncanonical layouts. Require exact ABI
      // output here, including dynamic offsets and padding in Multicall3 results.
      if (encodeParameters(returnTypes, values) !== result.toLowerCase()) {
        throw new CodecError(`Noncanonical ABI return data for ${name}`);
      }
      return values;
    },
  };
}

export function poolAddress([address]) {
  const normalized = address.toLowerCase();
  return BigInt(normalized) === 0n ? null : normalized;
}

export function swapQuote([amountOut, sqrtPriceX96After, initializedTicksCrossed, quoterGasEstimate]) {
  return {
    amountOut,
    sqrtPriceX96After,
    initializedTicksCrossed: Number(initializedTicksCrossed),
    quoterGasEstimate,
  };
}
