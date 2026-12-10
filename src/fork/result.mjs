import { ForkError, isHash, validateSnapshot } from './bridge.mjs';

const ADDRESS = /^0x[0-9a-f]{40}$/;
const UINT_MAX = (1n << 256n) - 1n;
const isAddress = value => typeof value === 'string' && ADDRESS.test(value) && !/^0x0+$/.test(value);
const positive = value => typeof value === 'bigint' && value > 0n && value <= UINT_MAX;
const uint = value => typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value) <= UINT_MAX;
const signed = value => uint(value) || (typeof value === 'string' && value.startsWith('-') &&
  value !== '-0' && uint(value.slice(1)));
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

export function forkInputs(registry, quote) {
  const snapshot = validateSnapshot(quote?.snapshot);
  const weth = registry?.tokens?.WETH?.address;
  const intermediate = quote.intermediateToken;
  const first = registry?.pools?.find(pool => pool.address === quote.firstPool);
  const second = registry?.pools?.find(pool => pool.address === quote.secondPool);
  const verifiedPair = pool => pool && isAddress(pool.address) &&
    ['uniswapV3', 'slipstream'].includes(pool.venue) &&
    ((pool.token0 === weth && pool.token1 === intermediate) ||
     (pool.token1 === weth && pool.token0 === intermediate));
  if (quote.kind !== 'quote' || quote.chainId !== 8453 || registry?.chainId !== 8453 ||
      registry?.morpho?.wethFlashLoanFeeBps !== 0 || !isAddress(weth) || !isAddress(intermediate) ||
      intermediate === weth || ![registry.tokens.USDC?.address, registry.tokens.cbBTC?.address].includes(intermediate) ||
      !verifiedPair(first) || !verifiedPair(second) || first.address === second.address ||
      !positive(quote.amountInWei) || !positive(quote.firstQuote?.amountOut) ||
      !positive(quote.secondQuote?.amountOut)) {
    throw new ForkError('Quote does not identify a verified Base round trip with positive swap outputs');
  }
  return {
    snapshot,
    identity: {
      blockNumber: snapshot.number.toString(), blockHash: snapshot.hash,
      firstPool: first.address, secondPool: second.address, amountInWei: quote.amountInWei.toString(),
    },
    minFirstOut: quote.firstQuote.amountOut,
    minFinalOut: quote.secondQuote.amountOut > quote.amountInWei ? quote.secondQuote.amountOut : quote.amountInWei,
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
    if (error !== null || !uint(initialWethWei) || !uint(afterRepayWethWei) || !signed(deltaWethWei) ||
        BigInt(afterRepayWethWei) - BigInt(initialWethWei) !== BigInt(deltaWethWei) ||
        BigInt(deltaWethWei) < inputs.minFinalOut - BigInt(expected.amountInWei)) fail();
  } else {
    if (afterRepayWethWei !== null || deltaWethWei !== null ||
        (initialWethWei !== null && !uint(initialWethWei))) fail();
  }
  // Free-form child diagnostics can contain credentials or provider response data.
  const diagnostic = {
    repaid: null,
    reverted: /^(?:repayment failed|insufficient weth to repay|InsufficientRepayment)(?:\(\))?$/i.test(error ?? '')
      ? 'Harness confirmed insufficient WETH for repayment' : 'Pinned executor reverted in the harness',
    unavailable: 'Pinned harness reported unavailable',
  }[status];
  return {
    ...expected, status, initialWethWei, afterRepayWethWei, deltaWethWei,
    gasUsed: null, gasSource: null, error: diagnostic,
  };
}
