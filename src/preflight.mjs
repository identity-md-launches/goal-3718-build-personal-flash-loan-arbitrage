import { encodeCall, decodeResult } from './codec/abi.mjs';
import { readFile } from 'node:fs/promises';
import { assertFresh, getPinnedBlock, parseQuantity } from './rpc/index.mjs';

const HASH = /^0x[0-9a-fA-F]{64}$/;
const CODE = /^0x(?:[0-9a-fA-F]{2})+$/;
const address = (x) => String(x).toLowerCase();
const blockRef = (hash) => ({ blockHash: hash, requireCanonical: true });
const hexQuantity = value => { try { return parseQuantity(value); } catch { return null; } };

function detail(error) { return String(error?.message ?? error).slice(0, 300); }
function add(checks, name, status, message, evidenceRefs = []) {
  checks.push({ name, status, detail: message, evidenceRefs });
}
function refs(entry) { return Array.isArray(entry?.evidenceRefs) ? entry.evidenceRefs : []; }
function decodeOne(type, result) {
  if (typeof result !== 'string') throw new Error('missing call result');
  return decodeResult([type], result)[0];
}
async function verifiedMorphoFee(registry) {
  try {
    const evidence = JSON.parse(await readFile(new URL('../evidence/morpho.json', import.meta.url), 'utf8'));
    const entry = evidence.entries?.find(x => address(x.address) === address(registry.morpho.address));
    return evidence.chainId === 8453 && entry?.flashFeeBps === 0 &&
      entry?.flashLoan?.signature === 'flashLoan(address,uint256,bytes)' &&
      entry?.callback?.signature === 'onMorphoFlashLoan(uint256,bytes)' &&
      typeof entry.flashFeeBasis === 'string' && entry.flashFeeBasis.length > 0 &&
      registry.morpho.wethFlashLoanFeeBps === 0;
  } catch { return false; }
}
async function many(client, tasks) {
  if (tasks.length > 16) {
    const results = [];
    for (let i = 0; i < tasks.length; i += 16) results.push(...await many(client, tasks.slice(i, i + 16)));
    return results;
  }
  return Promise.all(tasks.map(async ({ method, params }) => {
    try { return { value: await client.request(method, params) }; }
    catch (error) { return { error }; }
  }));
}
async function contractReads(client, tasks, pin, multicall) {
  if (multicall && tasks.length) {
    try {
      const inputs = tasks.map(task => [task.params[0].to, true, task.params[0].data]);
      const call = { to: multicall, data: encodeCall('aggregate3((address,bool,bytes)[])', [inputs]) };
      const raw = await client.request('eth_call', [call, pin]);
      const values = decodeResult(['(bool,bytes)[]'], raw)[0];
      if (!Array.isArray(values) || values.length !== tasks.length) throw new Error('Multicall3 returned the wrong number of results');
      return values.map(([success, returnData]) => success ? { value: returnData } : { error: new Error('Pinned contract call reverted') });
    } catch { /* A missing archive response or unsupported aggregate falls back to bounded pinned calls. */ }
  }
  return many(client, tasks);
}

/** Fresh Base readiness check. Every state read uses an EIP-1898 canonical hash reference. */
export async function runPreflight({ client, settings, registry, now = () => Date.now() }) {
  const checks = [];
  let snapshot = null, rpcChainId = null, lenderLiquidityWei = null;
  const result = () => ({ snapshot, rpcChainId, checks, lenderLiquidityWei,
    ready: checks.length > 0 && checks.filter(x => x.name !== 'executionCost').every(x => x.status === 'ok') });
  if (registry?.chainId !== 8453) {
    add(checks, 'registry.chainId', 'failed', 'Registry must describe Base mainnet (8453).');
    return result();
  }
  try {
    const [chain, block] = await many(client, [
      { method: 'eth_chainId', params: [] },
      { method: 'eth_getBlockByNumber', params: ['latest', false] },
    ]);
    if (chain.error) throw chain.error;
    rpcChainId = hexQuantity(chain.value);
    if (rpcChainId !== 8453n) {
      add(checks, 'chainId', 'failed', `Expected Base 8453, received ${rpcChainId === null ? 'invalid response' : rpcChainId}.`);
      return result();
    }
    add(checks, 'chainId', 'ok', 'Base mainnet (8453).');
    if (block.error) throw block.error;
    const b = block.value;
    if (!HASH.test(b?.hash ?? '') || !HASH.test(b?.parentHash ?? '') || hexQuantity(b?.number) === null || hexQuantity(b?.timestamp) === null) {
      add(checks, 'snapshot', 'failed', 'Latest block header is incomplete.');
      return result();
    }
    snapshot = { number: hexQuantity(b.number), hash: b.hash.toLowerCase(), parentHash: b.parentHash.toLowerCase(),
      timestamp: hexQuantity(b.timestamp), baseFeePerGas: hexQuantity(b.baseFeePerGas) };
    try { assertFresh(snapshot, settings.maxSnapshotAgeSeconds, now); }
    catch (error) {
      add(checks, 'snapshot', 'failed', detail(error));
      return result();
    }
    add(checks, 'snapshot', 'ok', `Complete latest L2 block ${snapshot.number} at ${snapshot.hash}.`);
  } catch (error) {
    add(checks, 'chain/snapshot', 'unavailable', detail(error));
    return result();
  }

  const pin = blockRef(snapshot.hash);
  const tasks = [];
  const queue = (name, method, params, test, evidenceRefs = []) => tasks.push({ name, method, params, test, evidenceRefs });
  const verified = [
    ['token.WETH', registry.tokens?.WETH], ['token.USDC', registry.tokens?.USDC], ['token.cbBTC', registry.tokens?.cbBTC],
    ['uniswapV3.factory', registry.venues?.uniswapV3?.factory], ['uniswapV3.quoter', registry.venues?.uniswapV3?.quoter],
    ['slipstream.factory', registry.venues?.slipstream?.factory], ['slipstream.quoter', registry.venues?.slipstream?.quoter],
    ['morpho', registry.morpho], ['feeOracle', registry.feeOracle],
    ...(registry.multicall ? [['multicall', registry.multicall]] : []),
    ...(registry.pools ?? []).map((p, i) => [`pool.${i}`, p]),
  ];
  const seen = new Set();
  for (const [name, entry] of verified) {
    if (!entry?.address || seen.has(address(entry.address))) continue;
    seen.add(address(entry.address));
    queue(`code.${name}`, 'eth_getCode', [entry.address, pin], x => CODE.test(x ?? '') && x !== '0x', refs(entry));
  }
  for (const [symbol, token] of Object.entries(registry.tokens ?? {})) {
    queue(`decimals.${symbol}`, 'eth_call', [{ to: token.address, data: encodeCall('decimals()') }, pin],
      x => decodeOne('uint8', x) === BigInt(token.decimals), refs(token));
  }
  for (const [venue, item] of Object.entries(registry.venues ?? {})) {
    queue(`quoterFactory.${venue}`, 'eth_call', [{ to: item.quoter.address, data: encodeCall('factory()') }, pin],
      x => address(decodeOne('address', x)) === address(item.factory.address), [...refs(item.quoter), ...refs(item.factory)]);
  }
  for (const [i, pool] of (registry.pools ?? []).entries()) {
    const venue = registry.venues[pool.venue];
    const keyType = pool.venue === 'uniswapV3' ? 'uint24' : 'int24';
    const key = pool.venue === 'uniswapV3' ? pool.fee : pool.tickSpacing;
    const call = (to, sig, args = []) => [{ to, data: encodeCall(sig, args) }, pin];
    queue(`poolKey.${i}`, 'eth_call', call(venue.factory.address, `getPool(address,address,${keyType})`, [pool.token0, pool.token1, key]),
      x => address(decodeOne('address', x)) === address(pool.address), [...refs(pool), ...refs(venue.factory)]);
    queue(`poolFactory.${i}`, 'eth_call', call(pool.address, 'factory()'),
      x => address(decodeOne('address', x)) === address(venue.factory.address), refs(pool));
    for (const tokenIndex of [0, 1]) queue(`poolToken${tokenIndex}.${i}`, 'eth_call', call(pool.address, `token${tokenIndex}()`),
      x => address(decodeOne('address', x)) === address(pool[`token${tokenIndex}`]), refs(pool));
    queue(`poolKeyValue.${i}`, 'eth_call', call(pool.address, pool.venue === 'uniswapV3' ? 'fee()' : 'tickSpacing()'),
      x => decodeOne(pool.venue === 'uniswapV3' ? 'uint24' : 'int24', x) === BigInt(key), refs(pool));
  }
  queue('morpho.liquidity', 'eth_call', [{ to: registry.tokens.WETH.address,
    data: encodeCall('balanceOf(address)', [registry.morpho.address]) }, pin], x => {
    lenderLiquidityWei = decodeOne('uint256', x);
    return settings.loanSizesWei.some(size => size <= lenderLiquidityWei);
  }, [...refs(registry.morpho), ...refs(registry.tokens.WETH)]);
  const feeVerified = await verifiedMorphoFee(registry);
  add(checks, 'morpho.flashFee', feeVerified ? 'ok' : 'failed',
    feeVerified ? 'Committed Morpho source evidence records zero WETH flash-loan fee; repay principal.' : 'Missing or mismatched committed zero-fee WETH flash-loan evidence.', refs(registry.morpho));
  queue('feeOracle.l1Fee', 'eth_call', [{ to: registry.feeOracle.address, data: encodeCall('getL1Fee(bytes)', ['0x02']) }, pin],
    x => decodeOne('uint256', x) >= 0n, refs(registry.feeOracle));
  queue('feeOracle.l1FeeUpperBound', 'eth_call', [{ to: registry.feeOracle.address,
    data: encodeCall('getL1FeeUpperBound(uint256)', [600n]) }, pin],
    x => decodeOne('uint256', x) >= 0n, refs(registry.feeOracle));
  queue('feeOracle.operatorFee', 'eth_call', [{ to: registry.feeOracle.address, data: encodeCall('getOperatorFee(uint256)', [200000n]) }, pin],
    x => decodeOne('uint256', x) >= 0n, refs(registry.feeOracle));
  if (snapshot.baseFeePerGas === null) add(checks, 'baseFeePerGas', 'failed', 'Header lacks Base L2 base fee.');
  else add(checks, 'baseFeePerGas', 'ok', `L2 base fee ${snapshot.baseFeePerGas} wei/gas; configured tip ${settings.priorityFee.wei} wei/gas.`);

  const codeTasks = tasks.filter(task => task.method === 'eth_getCode');
  const codeResponses = await many(client, codeTasks);
  const responsesByTask = new Map(codeTasks.map((task, i) => [task, codeResponses[i]]));
  const multicallCodeTask = codeTasks.find(task => task.name === 'code.multicall');
  const multicallVerified = multicallCodeTask && CODE.test(responsesByTask.get(multicallCodeTask)?.value ?? '');
  const callTasks = tasks.filter(task => task.method === 'eth_call');
  const callResponses = await contractReads(client, callTasks, pin, multicallVerified ? registry.multicall.address : null);
  callTasks.forEach((task, i) => responsesByTask.set(task, callResponses[i]));
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i], response = responsesByTask.get(task);
    if (response?.error || response?.value == null) {
      add(checks, task.name, 'unavailable', detail(response?.error ?? 'missing RPC result'), task.evidenceRefs);
      continue;
    }
    try {
      const pass = task.test(response.value);
      add(checks, task.name, pass ? 'ok' : 'failed', pass ? 'Verified at canonical snapshot.' : 'Onchain value differs from registry or available liquidity is insufficient.', task.evidenceRefs);
    } catch (error) { add(checks, task.name, 'unavailable', detail(error), task.evidenceRefs); }
  }
  const l1FeeBound = checks.find(check => check.name === 'feeOracle.l1FeeUpperBound');
  add(checks, 'executionCost', 'unavailable', l1FeeBound.status !== 'ok'
    ? 'Costing cannot be complete: the pinned getL1FeeUpperBound(uint256) probe failed.'
    : 'Full transaction gas and serialized envelope must come from the execution inputs provider; quotes alone are incomplete.');
  try {
    const verified = await getPinnedBlock(client, `0x${snapshot.number.toString(16)}`);
    if (['hash', 'parentHash', 'timestamp', 'baseFeePerGas'].some(field => verified[field] !== snapshot[field])) {
      add(checks, 'canonical', 'failed', 'Snapshot header changed; discard results.');
    } else add(checks, 'canonical', 'ok', 'Snapshot header remains canonical.');
  } catch (error) { add(checks, 'canonical', 'unavailable', detail(error)); }
  try {
    assertFresh(snapshot, settings.maxSnapshotAgeSeconds, now);
    add(checks, 'freshAtPublish', 'ok', 'Snapshot is within the configured freshness window.');
  } catch (error) { add(checks, 'freshAtPublish', 'failed', detail(error)); }
  return result();
}
