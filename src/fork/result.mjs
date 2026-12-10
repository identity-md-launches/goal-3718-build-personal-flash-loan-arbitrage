import { decodeResult, encodeCall } from '../codec/index.mjs';
import { ForkError, isHash, validateSnapshot } from './bridge.mjs';

const ADDRESS = /^0x[0-9a-f]{40}$/;
const UINT_MAX = (1n << 256n) - 1n;
const isAddress = value => typeof value === 'string' && ADDRESS.test(value) && !/^0x0+$/.test(value);
const positive = value => typeof value === 'bigint' && value > 0n && value <= UINT_MAX;
const uint = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) <= UINT_MAX;
const minimumOutputSelector = encodeCall('MinimumOutput(uint8,uint256,uint256)', [0n, 0n, 0n]).slice(0, 10);

export function minimumOutput(data) {
  if (typeof data !== 'string' || data.length !== 202 ||
      data.slice(0, 10).toLowerCase() !== minimumOutputSelector) return null;
  try {
    const [leg, actual, minimum] = decodeResult(['uint8', 'uint256', 'uint256'], '0x' + data.slice(10));
    return (leg === 1n || leg === 2n) && actual < minimum ? { leg, actual, minimum } : null;
  } catch { return null; }
}

const marker = 'FLASHSCAN_FORK_RESULT ';

function common(identity) { return { schemaVersion: 1, chainId: 8453, ...identity }; }

export function unavailable(identity, quote, error) {
  return {
    ...common(identity ?? {
      blockNumber: typeof quote?.snapshot?.number === 'bigint' && quote.snapshot.number >= 0n
        ? quote.snapshot.number.toString() : null,
      blockHash: isHash(quote?.snapshot?.hash) ? quote.snapshot.hash.toLowerCase() : null,
      firstPool: isAddress(quote?.firstPool) ? quote.firstPool : null,
      secondPool: isAddress(quote?.secondPool) ? quote.secondPool : null,
      amountInWei: positive(quote?.amountInWei) ? quote.amountInWei.toString() : null,
    }),
    status: 'unavailable',
    initialWethWei: null, afterRepayWethWei: null, deltaWethWei: null,
    gasUsed: null, gasSource: null,
    error: error instanceof ForkError ? error.message : 'Local fork wrapper failed',
  };
}

export function forkInputs(registry, quote, minNetMarginWei = 0n) {
  const snapshot = validateSnapshot(quote?.snapshot);
  const weth = registry?.tokens?.WETH?.address?.toLowerCase();
  const intermediate = quote?.intermediateToken?.toLowerCase();
  const first = registry?.pools?.find(pool => pool.address?.toLowerCase() === quote?.firstPool?.toLowerCase());
  const second = registry?.pools?.find(pool => pool.address?.toLowerCase() === quote?.secondPool?.toLowerCase());
  const verifiedPair = pool => pool && isAddress(pool.address?.toLowerCase()) &&
    ['uniswapV3', 'slipstream'].includes(pool.venue) &&
    ((pool.token0?.toLowerCase() === weth && pool.token1?.toLowerCase() === intermediate) ||
     (pool.token1?.toLowerCase() === weth && pool.token0?.toLowerCase() === intermediate));
  if (quote.kind !== 'quote' || quote.chainId !== 8453 || registry?.chainId !== 8453 ||
      registry?.morpho?.wethFlashLoanFeeBps !== 0 || !isAddress(weth) || !isAddress(intermediate) ||
      intermediate === weth || ![registry.tokens.USDC?.address?.toLowerCase(), registry.tokens.cbBTC?.address?.toLowerCase()].includes(intermediate) ||
      !verifiedPair(first) || !verifiedPair(second) || first.address.toLowerCase() === second.address.toLowerCase() ||
      !positive(quote.amountInWei) || !positive(quote.firstQuote?.amountOut) ||
      !positive(quote.secondQuote?.amountOut)) {
    throw new ForkError('Quote does not identify a verified Base round trip with positive swap outputs');
  }
  if (minNetMarginWei !== 0n && (!positive(minNetMarginWei) || quote.amountInWei + minNetMarginWei > UINT_MAX)) {
    throw new ForkError('Invalid fork gross margin floor');
  }
  const configuredFloor = quote.amountInWei + minNetMarginWei;
  const quotedFinalOut = quote.secondQuote.amountOut;
  return {
    snapshot,
    identity: {
      blockNumber: snapshot.number.toString(), blockHash: snapshot.hash,
      firstPool: first.address.toLowerCase(), secondPool: second.address.toLowerCase(), amountInWei: quote.amountInWei.toString(),
    },
    minFirstOut: quote.firstQuote.amountOut,
    minFinalOut: quotedFinalOut > configuredFloor ? quotedFinalOut : configuredFloor,
    quotedFinalOut,
  };
}

export function parseForkResult(output, inputs) {
  const fail = () => { throw new ForkError('Invalid or missing FLASHSCAN_FORK_RESULT evidence'); };
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith(marker));
  if (lines.length !== 1) fail();
  let result;
  try { result = JSON.parse(lines[0].slice(marker.length)); }
  catch { fail(); }
  const expected = common(inputs.identity);
  if (!result || typeof result !== 'object' || Array.isArray(result)) fail();
  for (const key of ['blockHash', 'firstPool', 'secondPool']) {
    if (typeof result[key] !== 'string') fail();
    result[key] = result[key].toLowerCase();
  }
  if (Object.entries(expected).some(([key, value]) => result[key] !== value)) fail();

  const { status, initialWethWei, afterRepayWethWei, deltaWethWei, gasUsed, gasSource, error } = result;
  if (!['repaid', 'reverted', 'unavailable'].includes(status) ||
      (error !== null && typeof error !== 'string') ||
      !((gasUsed === null && gasSource === null) ||
        (uint(gasUsed) && gasUsed !== '0' && ['forkTransaction', 'pinnedEstimateGas'].includes(gasSource)))) fail();
  if (status === 'repaid') {
    // The Solidity v1 marker omits minima. The managed invocation supplies
    // them to the pinned single-test harness. Reject conflicting echoes.
    for (const key of ['minFirstOut', 'minFinalOut', 'quotedFinalOut']) {
      if (Object.hasOwn(result, key) && result[key] !== inputs[key].toString()) fail();
    }
    const principal = BigInt(expected.amountInWei);
    if (error !== null || initialWethWei !== '0' || !uint(afterRepayWethWei) ||
        deltaWethWei !== afterRepayWethWei ||
        BigInt(afterRepayWethWei) + principal !== inputs.quotedFinalOut ||
        inputs.quotedFinalOut < inputs.minFinalOut) fail();
  } else {
    if (afterRepayWethWei !== null || deltaWethWei !== null ||
        (initialWethWei !== null && !uint(initialWethWei))) fail();
  }
  // Free-form child diagnostics can contain credentials or provider response data.
  const minimum = status === 'reverted' && typeof error === 'string' &&
    error.startsWith('execute reverted: ') ? minimumOutput(error.slice('execute reverted: '.length)) : null;
  let diagnostic = null;
  if (status === 'unavailable') diagnostic = 'Pinned harness reported unavailable';
  if (status === 'reverted') {
    if (minimum && minimum.minimum === (minimum.leg === 1n ? inputs.minFirstOut : inputs.minFinalOut)) {
      diagnostic = `Swap leg ${minimum.leg} returned ${minimum.actual} below minimum ${minimum.minimum}`;
    } else if (/^(?:repayment failed|insufficient weth to repay|InsufficientRepayment)(?:\(\))?$/i.test(error ?? '')) {
      diagnostic = 'Harness confirmed insufficient WETH for repayment';
    } else {
      diagnostic = 'Pinned executor reverted in the harness';
    }
  }
  return {
    ...expected, status, initialWethWei, afterRepayWethWei, deltaWethWei,
    gasUsed: null, gasSource: null, error: diagnostic,
  };
}
