import { readFile } from 'node:fs/promises';
import { isAddress, normalizeAddress } from '../codec/index.mjs';
import tokens from '../../evidence/tokens.json' with { type: 'json' };
import morpho from '../../evidence/morpho.json' with { type: 'json' };
import uniswap from '../../evidence/uniswap-v3.json' with { type: 'json' };
import slipstream from '../../evidence/slipstream.json' with { type: 'json' };
import chain from '../../evidence/chain.json' with { type: 'json' };

const CHAIN_ID = 8453;
const MAX_POOLS = 20;
const ASSETS = ['WETH', 'USDC', 'cbBTC'];
const VENUES = ['uniswapV3', 'slipstream'];
const TOKEN_CAPTURE = 'evidence/tokens.json';
const MORPHO_CAPTURE = 'evidence/morpho.json';
const UNI_CAPTURE = 'evidence/uniswap-v3.json';
const SLIP_CAPTURE = 'evidence/slipstream.json';
const CHAIN_CAPTURE = 'evidence/chain.json';
const ABI = 'evidence/abi';
const CURRENT_UNISWAP_BASE_DEPLOYMENTS =
  'https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments';
const CAPTURES = new Map([
  [TOKEN_CAPTURE, tokens], [MORPHO_CAPTURE, morpho], [UNI_CAPTURE, uniswap],
  [SLIP_CAPTURE, slipstream], [CHAIN_CAPTURE, chain],
]);

function requireValid(condition, field, reason) {
  if (!condition) throw new Error(`Invalid registry ${field}: ${reason}`);
}

function requireShape(value, keys, field) {
  requireValid(
    value !== null && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
    field, `expected fields ${keys.join(', ')}`,
  );
}

function address(value, field) {
  requireValid(isAddress(value) && BigInt(value) !== 0n, field, 'expected a nonzero address');
  try {
    return normalizeAddress(value).toLowerCase();
  } catch {
    throw new Error(`Invalid registry ${field}: invalid address checksum`);
  }
}

function sameAddress(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

function evidenceRefs(refs, entry, capturePath, additionalRefs, field) {
  const sources = new Set([capturePath, ...entry.sources, ...additionalRefs]);
  requireValid(Array.isArray(refs) && refs.includes(capturePath) &&
    refs.every((ref) => sources.has(ref)),
  field, 'expected nonempty references to sources for this entry, including the matching capture');
  return [...new Set(refs)];
}

function provenance(value, capturePath, field) {
  const capture = CAPTURES.get(capturePath);
  requireValid(capture?.chainId === CHAIN_ID && Number.isSafeInteger(capture.block?.number) &&
    capture.block.number > 0 && /^0x[0-9a-f]{64}$/i.test(capture.block.hash),
  field, 'invalid committed Base capture block');
  const expected = {
    capture: capturePath,
    block: { number: String(capture.block.number), hash: capture.block.hash.toLowerCase() },
  };
  // The field is optional for existing owner registries. The returned entry always
  // carries the actual capture pin, even when an older input omits it.
  if (value !== undefined) {
    requireShape(value, ['capture', 'block'], `${field}.provenance`);
    requireShape(value.block, ['number', 'hash'], `${field}.provenance.block`);
    requireValid(value.capture === expected.capture && value.block.number === expected.block.number &&
      value.block.hash === expected.block.hash,
    `${field}.provenance`, 'capture path or block number/hash differs from the committed capture');
  }
  return expected;
}

function verifiedAddress(value, entry, capturePath, additionalRefs, field, extraKeys = []) {
  requireShape(value, ['address', 'evidenceRefs', ...extraKeys,
    ...(Object.hasOwn(value ?? {}, 'provenance') ? ['provenance'] : [])], field);
  const normalized = address(value.address, field);
  requireValid(sameAddress(normalized, entry.address), field, 'address is absent from the capture');
  return {
    address: normalized,
    evidenceRefs: evidenceRefs(value.evidenceRefs, entry, capturePath, additionalRefs, field),
    provenance: provenance(value.provenance, capturePath, field),
  };
}

function loadVerificationBlock(block) {
  requireShape(block, ['number', 'hash'], 'verificationBlock');
  requireValid(typeof block.number === 'string' && /^[1-9][0-9]*$/.test(block.number) &&
    typeof block.hash === 'string' && /^0x[0-9a-f]{64}$/i.test(block.hash),
  'verificationBlock', 'expected a decimal block number and block hash');
  const hash = block.hash.toLowerCase();
  const captures = [tokens, morpho, uniswap, slipstream, chain];
  requireValid(captures.every((capture) => capture.chainId === CHAIN_ID) && captures.some(
    (capture) => String(capture.block.number) === block.number && capture.block.hash === hash,
  ), 'verificationBlock', 'number and hash must match a Base capture');
  return { number: BigInt(block.number), hash };
}

function loadTokens(value) {
  requireShape(value, ASSETS, 'tokens');
  return Object.fromEntries(ASSETS.map((symbol) => {
    const field = `tokens.${symbol}`;
    const token = value[symbol];
    const entry = tokens.entries.find(({ name }) => name === symbol);
    const verified = verifiedAddress(token, entry, TOKEN_CAPTURE, [entry.abiSource], field, ['decimals']);
    requireValid(Number.isSafeInteger(token.decimals) && token.decimals === entry.decimals &&
      entry.reads.some((read) => read.call === 'decimals()' && read.result === token.decimals),
    field, 'decimals differ from the captured ERC-20 read');
    return [symbol, { ...verified, decimals: token.decimals }];
  }));
}

function loadVenue(value, name, weth) {
  const field = `venues.${name}`;
  requireShape(value, ['factory', 'quoter'], field);
  const isUni = name === 'uniswapV3';
  const capture = isUni ? uniswap : slipstream;
  const capturePath = isUni ? UNI_CAPTURE : SLIP_CAPTURE;
  const factory = isUni
    ? capture.entries.find((entry) => entry.name === 'UniswapV3Factory')
    : capture.entries.find((entry) => entry.quoter && sameAddress(entry.address, value.factory?.address));
  requireValid(factory, field, 'unknown factory');
  const quoter = capture.entries.find((entry) => isUni
    ? entry.name === 'QuoterV2'
    : entry.generation === factory.generation && sameAddress(entry.address, factory.quoter));
  requireValid(quoter?.reads.some((read) => read.call === 'factory()' && sameAddress(read.result, factory.address)) &&
    quoter.reads.some((read) => read.call === 'WETH9()' && sameAddress(read.result, weth)),
  field, 'capture must link the factory, quoter and WETH');
  const dir = `${ABI}/${isUni ? 'uniswap-v3' : 'slipstream'}`;
  return {
    factory: verifiedAddress(value.factory, factory, capturePath,
      [`${dir}/${isUni ? 'UniswapV3Factory' : 'factory'}.json`,
        ...(isUni ? [CURRENT_UNISWAP_BASE_DEPLOYMENTS] : [])], `${field}.factory`),
    quoter: verifiedAddress(value.quoter, quoter, capturePath,
      [`${dir}/${isUni ? 'QuoterV2' : 'quoter'}.json`,
        ...(isUni ? [CURRENT_UNISWAP_BASE_DEPLOYMENTS] : [])], `${field}.quoter`),
  };
}

function loadPools(pools, assets, venues) {
  requireValid(Array.isArray(pools) && pools.length <= MAX_POOLS, 'pools', 'expected an array of up to 20 pools');
  const seen = new Set();
  const weth = assets.WETH.address;
  const intermediateTokens = [assets.USDC.address, assets.cbBTC.address];

  return pools.map((pool, index) => {
    const field = `pools[${index}]`;
    const venue = pool?.venue;
    requireValid(VENUES.includes(venue), field, 'unknown venue');
    const isUni = venue === 'uniswapV3';
    const key = isUni ? 'fee' : 'tickSpacing';
    requireShape(pool, ['address', 'token0', 'token1', 'evidenceRefs', 'venue', key,
      ...(Object.hasOwn(pool ?? {}, 'provenance') ? ['provenance'] : [])], field);
    const poolAddress = address(pool.address, field);
    const token0 = address(pool.token0, `${field}.token0`);
    const token1 = address(pool.token1, `${field}.token1`);
    requireValid((token0 === weth && intermediateTokens.includes(token1)) ||
      (token1 === weth && intermediateTokens.includes(token0)), field, 'expected a WETH/USDC or WETH/cbBTC pool');

    const value = pool[key];
    requireValid(Number.isSafeInteger(value) && value >= (isUni ? 0 : 1) &&
      value <= (isUni ? 0xffffff : 0x7fffff), field, `invalid ${key}`);
    requireValid(!seen.has(poolAddress), field, 'duplicate pool address');
    seen.add(poolAddress);

    // Slipstream retained the full per-pool reads even for its unranked entries.
    const entries = isUni ? uniswap.pools : [...slipstream.pools, ...slipstream.skipped];
    const entry = entries.find((candidate) => sameAddress(candidate.address, poolAddress));
    requireValid(entry && sameAddress(entry.token0, token0) && sameAddress(entry.token1, token1) &&
      entry[key] === value, field, 'address, onchain token order or key differs from the capture');

    const selected = venues[venue];
    if (!isUni) {
      requireValid(sameAddress(entry.factory, selected.factory.address) &&
        sameAddress(entry.quoter, selected.quoter.address), field, 'Slipstream pool belongs to a different generation');
    }
    const lookups = isUni ? uniswap.getPoolReads : entry.reads;
    const signature = isUni ? 'getPool(address,address,uint24)' : 'getPool(address,address,int24)';
    requireValid(lookups.some((read) => read.call === signature && sameAddress(read.to, selected.factory.address) &&
      sameAddress(read.args[0], token0) && sameAddress(read.args[1], token1) && read.args[2] === value &&
      sameAddress(read.result, poolAddress)), field, 'missing a matching captured factory lookup');

    const capturePath = isUni ? UNI_CAPTURE : SLIP_CAPTURE;
    const poolAbi = `${ABI}/${isUni ? 'uniswap-v3/UniswapV3Pool' : 'slipstream/pool'}.json`;
    const refs = evidenceRefs(pool.evidenceRefs, entry, capturePath, [poolAbi], field);
    return { address: poolAddress, token0, token1, evidenceRefs: refs,
      provenance: provenance(pool.provenance, capturePath, field), venue, [key]: value };
  });
}

export async function loadRegistry(registryPath) {
  const registry = JSON.parse(await readFile(registryPath, 'utf8'));
  requireShape(registry, [
    'schemaVersion', 'chainId', 'verificationBlock', 'tokens', 'venues', 'morpho', 'feeOracle', 'multicall', 'pools',
  ], 'root');
  requireValid(registry.schemaVersion === 1, 'schemaVersion', 'expected version 1');
  requireValid(registry.chainId === CHAIN_ID, 'chainId', 'expected Base mainnet (8453)');
  const verificationBlock = loadVerificationBlock(registry.verificationBlock);
  const assets = loadTokens(registry.tokens);
  requireShape(registry.venues, VENUES, 'venues');
  const venues = Object.fromEntries(VENUES.map((name) =>
    [name, loadVenue(registry.venues[name], name, assets.WETH.address)]));

  const lender = morpho.entries.find(({ name }) => name === 'Morpho Blue');
  const morphoAddress = verifiedAddress(registry.morpho, lender, MORPHO_CAPTURE,
    [`${ABI}/morpho/Morpho.json`, `${ABI}/morpho/IMorphoFlashLoanCallback.json`], 'morpho', ['wethFlashLoanFeeBps']);
  requireValid(registry.morpho.wethFlashLoanFeeBps === 0 && lender.flashFeeBps === 0 &&
    sameAddress(lender.flashLiquidityToken, assets.WETH.address), 'morpho', 'expected the captured zero-fee WETH loan');
  const feeOracle = verifiedAddress(registry.feeOracle, chain.entries.find(
    ({ name }) => name === 'GasPriceOracle (OP Stack predeploy)',
  ), CHAIN_CAPTURE, [`${ABI}/opstack/GasPriceOracle.json`], 'feeOracle');
  const multicall = registry.multicall === null ? null : verifiedAddress(
    registry.multicall, chain.entries.find(({ name }) => name === 'Multicall3'),
    CHAIN_CAPTURE, [`${ABI}/opstack/Multicall3.json`], 'multicall',
  );

  return {
    schemaVersion: 1,
    chainId: CHAIN_ID,
    verificationBlock,
    tokens: assets,
    venues,
    morpho: { ...morphoAddress, wethFlashLoanFeeBps: lender.flashFeeBps },
    feeOracle,
    multicall,
    pools: loadPools(registry.pools, assets, venues),
  };
}
