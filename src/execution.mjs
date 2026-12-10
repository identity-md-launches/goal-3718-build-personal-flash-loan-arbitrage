/** Full-transaction inputs for the scan hook. No upstream writes or key handling.
 *
 * Successful samples use a fresh isolated fork every time. Incomplete samples
 * have {gas:null, tx:null, incomplete:true, missing:[stable reason]}; consumers
 * must pass these null inputs to cost.mjs and must not qualify the quote.
 * The optional second argument is dependency injection for OFFLINE UNIT TESTS.
 */
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import {
  encodeCall, encodeParameters, decodeResult, normalizeAddress, keccak256,
  rlpEncode, bytesToHex, serializeEip1559,
} from './codec/index.mjs';
import { archiveParams } from './fork/bridge.mjs';
import { ReorgError, StaleError } from './rpc/client.mjs';

const EXECUTE = 'execute(uint256,address,address,uint256,uint256)';
const CONSTRUCTOR = ['morpho_', 'weth_', 'intermediate_', 'firstPool_', 'secondPool_'];
// Init code for a read-only eth_call. Returns NUMBER, TIMESTAMP, BASEFEE,
// CHAINID, GASLIMIT, COINBASE and PREVRANDAO from the EVM, independently of RPC headers.
const CONTEXT_PROBE = '0x43600052426020524860405246606052456080524160a0524460c05260e06000f3';
const ARTIFACT = 'out/FlashArb.sol/FlashArb.json';
const GAS_CAP = 5_000_000n;
const SETUP_GAS_CAP = 8_000_000n;
const MAX_CALLS = 256;
const MAX_SLOTS = 32;
const UINT256 = (1n << 256n) - 1n;
const hex = n => `0x${n.toString(16)}`;
const word = n => `0x${n.toString(16).padStart(64, '0')}`;
const validBytes = v => typeof v === 'string' && /^0x(?:[0-9a-fA-F]{2})+$/.test(v);
const hash = v => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);
const addr = v => normalizeAddress(v).toLowerCase();
const nonzero = v => addr(v) !== `0x${'0'.repeat(40)}`;

class Unavailable extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
function requireThat(ok, reason) { if (!ok) throw new Unavailable(reason); }
function uint(v) {
  requireThat(typeof v === 'bigint' && v >= 0n && v <= UINT256, 'invalid-input');
  return v;
}
function quantity(v) {
  requireThat(typeof v === 'string' && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(v), 'invalid-rpc-quantity');
  return BigInt(v);
}
function pinFailure(error) {
  return error instanceof ReorgError || error instanceof StaleError ||
    /reorg|stale/i.test(`${error?.name ?? ''} ${error?.code ?? ''} ${error?.kind ?? ''}`);
}
function incomplete(reason) {
  return { gas: null, tx: null, incomplete: true, missing: [`execution:${reason}`] };
}

function validate({ route, snapshot, amountIn, firstQuote, secondQuote }, settings, registry) {
  requireThat(registry?.chainId === 8453 && registry?.schemaVersion === 1, 'invalid-registry');
  requireThat(registry.morpho?.wethFlashLoanFeeBps === 0, 'unsupported-loan-fee');
  requireThat(nonzero(registry.morpho.address), 'invalid-registry');
  requireThat(addr(route.tokenIn) === addr(registry.tokens.WETH.address), 'invalid-route');
  const intermediate = addr(route.intermediateToken);
  requireThat(['USDC', 'cbBTC'].some(k => addr(registry.tokens[k].address) === intermediate), 'invalid-route');
  requireThat(addr(route.firstPool.address) !== addr(route.secondPool.address), 'invalid-route');
  requireThat(Array.isArray(registry.pools) && registry.pools.length <= 20, 'invalid-registry');
  for (const candidate of [route.firstPool, route.secondPool]) {
    const matches = registry.pools.filter(p => addr(p.address) === addr(candidate.address));
    requireThat(matches.length === 1 && nonzero(candidate.address), 'invalid-route');
    const pool = matches[0];
    requireThat(['uniswapV3', 'slipstream'].includes(pool.venue) && candidate.venue === pool.venue, 'invalid-route');
    requireThat(addr(candidate.token0) === addr(pool.token0) && addr(candidate.token1) === addr(pool.token1), 'invalid-route');
    const key = pool.venue === 'uniswapV3' ? 'fee' : 'tickSpacing';
    requireThat(Number.isSafeInteger(pool[key]) && pool[key] > 0 &&
      pool[key] < (pool.venue === 'uniswapV3' ? 1_000_000 : 2 ** 23) && candidate[key] === pool[key], 'invalid-route');
    requireThat(new Set([addr(pool.token0), addr(pool.token1)]).size === 2 &&
      [addr(pool.token0), addr(pool.token1)].includes(addr(route.tokenIn)) &&
      [addr(pool.token0), addr(pool.token1)].includes(intermediate), 'invalid-route');
    requireThat(Array.isArray(pool.evidenceRefs) && pool.evidenceRefs.length > 0, 'invalid-registry');
  }
  uint(amountIn);
  requireThat(amountIn > 0n && settings.loanSizesWei?.includes(amountIn), 'unconfigured-size');
  requireThat(uint(firstQuote?.amountOut) > 0n && uint(secondQuote?.amountOut) > 0n, 'invalid-quote');
  uint(snapshot?.number); uint(snapshot?.timestamp); uint(snapshot?.baseFeePerGas);
  requireThat(hash(snapshot.hash), 'invalid-snapshot');
  uint(settings.minNetMarginWei); uint(settings.priorityFee?.wei);
  requireThat(settings.priorityFee.mode === 'fixed', 'invalid-settings');
  requireThat(Number.isSafeInteger(settings.gasSafetyMarginBps) && settings.gasSafetyMarginBps >= 0 &&
    Number.isSafeInteger(settings.requestTimeoutMs) && settings.requestTimeoutMs > 0 &&
    Number.isSafeInteger(settings.maxSnapshotAgeSeconds) && settings.maxSnapshotAgeSeconds > 0, 'invalid-settings');
}

// Only finite, statically allocated storage is copied from constructor setup.
// Dynamic data/mappings would need a complete storage proof and are refused.
function artifactData(artifact) {
  const signature = x => `${x.name}(${(x.inputs ?? []).map(i => i.type).join(',')})`;
  requireThat(Array.isArray(artifact?.abi), 'invalid-artifact');
  const constructors = artifact.abi.filter(x => x.type === 'constructor');
  requireThat(constructors.length === 1 && constructors[0].inputs?.length === CONSTRUCTOR.length &&
    constructors[0].inputs.every((input, i) => input.type === 'address' && input.name === CONSTRUCTOR[i]), 'artifact-abi-mismatch');
  requireThat(artifact.abi.some(x => x.type === 'function' && signature(x) === EXECUTE &&
    x.stateMutability === 'nonpayable' && x.outputs?.length === 1 && x.outputs[0].type === 'uint256'), 'artifact-abi-mismatch');
  const creation = artifact.bytecode?.object;
  const runtime = artifact.deployedBytecode?.object;
  requireThat(validBytes(creation) && validBytes(runtime) && creation.length <= 100_002 && runtime.length <= 49_154, 'invalid-artifact-bytecode');
  for (const object of [artifact.bytecode, artifact.deployedBytecode]) {
    requireThat(!Object.values(object.linkReferences ?? {}).some(files => Object.keys(files).length), 'unlinked-artifact');
  }
  const layout = artifact.storageLayout;
  requireThat(Array.isArray(layout?.storage) && layout.types && typeof layout.types === 'object', 'missing-storage-layout');
  function staticType(id, depth = 0) {
    const t = layout.types[id];
    requireThat(depth < 16 && t?.encoding === 'inplace' && /^\d+$/.test(String(t.numberOfBytes)), 'unsupported-constructor-storage');
    if (t.base) staticType(t.base, depth + 1);
    for (const m of t.members ?? []) staticType(m.type, depth + 1);
    return BigInt(t.numberOfBytes);
  }
  const slots = new Set();
  for (const entry of layout.storage) {
    requireThat(/^\d+$/.test(entry.slot) && Number.isInteger(entry.offset) && entry.offset >= 0 && entry.offset < 32, 'invalid-storage-layout');
    const count = (staticType(entry.type) + BigInt(entry.offset) + 31n) / 32n;
    requireThat(count <= BigInt(MAX_SLOTS), 'constructor-storage-budget');
    for (let i = 0n; i < count; i++) slots.add(BigInt(entry.slot) + i);
  }
  requireThat(slots.size <= MAX_SLOTS, 'constructor-storage-budget');
  const immutableRanges = Object.values(artifact.deployedBytecode.immutableReferences ?? {}).flat();
  for (const range of immutableRanges) requireThat(Number.isSafeInteger(range.start) &&
    Number.isSafeInteger(range.length) && range.start >= 0 && range.length === 32 &&
    2 + 2 * (range.start + range.length) <= runtime.length, 'invalid-artifact-immutables');
  const getters = ['caller', ...CONSTRUCTOR.map(name => name.slice(0, -1))];
  const addressGetters = getters.filter(name => artifact.abi.some(entry =>
    entry.type === 'function' && entry.name === name && entry.stateMutability === 'view' &&
    entry.inputs?.length === 0 && entry.outputs?.length === 1 && entry.outputs[0].type === 'address'));
  requireThat(immutableRanges.length === 0 || addressGetters.length === getters.length, 'artifact-immutable-abi-mismatch');
  return { creation, runtime, slots: [...slots], immutableRanges, addressGetters };
}
function checkRuntime(code, artifact) {
  requireThat(validBytes(code) && code.length === artifact.runtime.length, 'deployed-code-mismatch');
  const mask = value => {
    const bytes = Buffer.from(value.slice(2), 'hex');
    for (const { start, length } of artifact.immutableRanges) bytes.fill(0, start, start + length);
    return bytes.toString('hex');
  };
  requireThat(mask(code) === mask(artifact.runtime), 'deployed-code-mismatch');
}

/** Bind as runScan({...ctx, getExecutionInputs: makeExecutionInputsProvider(...)}).
 * Build once offline with: forge build --offline --extra-output storageLayout
 * No build subprocess or archive discovery is performed by a scan invocation.
 */
export function makeExecutionInputsProvider(options, dependencies = {}) {
  return executionInputsProvider(options, dependencies, false);
}

/** Reproduce a historical journal quote using exactly the harness floors. */
export function measureHistoricalExecution({ client, settings, registry, inputs, quote }) {
  const find = address => registry.pools.find(pool => pool.address.toLowerCase() === address);
  const measure = executionInputsProvider({ client, registry, settings: {
    ...settings, loanSizesWei: [quote.amountInWei],
    minNetMarginWei: inputs.minFinalOut - quote.amountInWei,
  } }, {}, true);
  return measure({ route: { tokenIn: registry.tokens.WETH.address, intermediateToken: quote.intermediateToken,
    firstPool: find(inputs.identity.firstPool), secondPool: find(inputs.identity.secondPool) },
  snapshot: inputs.snapshot, amountIn: quote.amountInWei, firstQuote: quote.firstQuote,
  secondQuote: quote.secondQuote });
}

function executionInputsProvider({ client, settings, registry }, dependencies, historical) {
  settings = structuredClone(settings);
  registry = structuredClone(registry);
  const now = dependencies.now ?? Date.now;
  const monotonic = () => performance.now();
  const loadArtifact = dependencies.loadArtifact ?? (async () => JSON.parse(await readFile(ARTIFACT, 'utf8')));
  const openFork = dependencies.withPinnedAnvil ?? (async (args, fn) => {
    let module;
    try { module = await import('./fork/index.mjs'); }
    catch { throw new Unavailable('fork-wrapper-unavailable'); }
    return module.withPinnedAnvil(args, fn);
  });
  const makeCaller = dependencies.makeCaller ?? (() => bytesToHex(randomBytes(20)));

  return async function getExecutionInputs(input) {
    let stage = 'invalid-input';
    let minFirstOut, minFinalOut;
    try {
      validate(input, settings, registry);
      // Detach mutable scan objects across all await points.
      const { route, snapshot, amountIn, firstQuote, secondQuote } = structuredClone(input);
      snapshot.hash = snapshot.hash.toLowerCase();
      const fresh = () => {
        if (historical) return;
        const age = BigInt(Math.floor(now() / 1000)) - snapshot.timestamp;
        if (age > BigInt(settings.maxSnapshotAgeSeconds) || age < -2n) throw new StaleError('execution snapshot is stale or future dated');
      };
      fresh();
      if (!historical && (secondQuote.amountOut - amountIn <= 0n || secondQuote.amountOut - amountIn < settings.minNetMarginWei)) {
        return incomplete('gross-below-margin');
      }
      const configuredFloor = uint(amountIn + settings.minNetMarginWei);
      minFirstOut = firstQuote.amountOut;
      minFinalOut = configuredFloor > secondQuote.amountOut ? configuredFloor : secondQuote.amountOut;
      const quotedDeltaWethWei = secondQuote.amountOut - amountIn;
      stage = 'artifact-unavailable';
      const artifact = artifactData(await loadArtifact());
      const started = monotonic();
      const deadline = started + Math.min(60_000, settings.requestTimeoutMs * 8);
      let localCalls = 0;
      let upstreamCalls = 0;
      let expired = false;
      const controller = new AbortController();
      const timeoutError = () => {
        const error = new Unavailable('measurement-timeout');
        expired = true;
        controller.abort(error);
        return error;
      };
      // Both upstream and fork traffic is bounded. After timeout no further RPC
      // is dispatched; the wrapper owns process/proxy cleanup on callback exit.
      const bounded = (request, local = false) => async (method, params = []) => {
        fresh();
        const remaining = deadline - monotonic();
        requireThat(!expired && remaining > 0, 'measurement-budget');
        const calls = local ? ++localCalls : ++upstreamCalls;
        requireThat(calls <= MAX_CALLS, 'measurement-budget');
        let timer;
        try {
          const result = await Promise.race([
            Promise.resolve().then(() => request(method, params)),
            new Promise((_, reject) => { timer = setTimeout(() => {
              reject(timeoutError());
            }, Math.min(remaining, settings.requestTimeoutMs * (local ? 4 : 1))); }),
          ]);
          if (monotonic() >= deadline) throw timeoutError();
          return result;
        } finally { clearTimeout(timer); }
      };
      const upstream = bounded(client.request.bind(client));
      const forkClient = { request: (method, params = []) => {
        const allowed = archiveParams(method, params, snapshot);
        requireThat(allowed, 'upstream-write-refused');
        return upstream(method, allowed);
      } };
      // Do not leave the original client's batching method as a write/budget
      // bypass for a peer that elects to batch its archive reads.
      forkClient.batch = requests => Promise.all(requests.map(({ method, params }) => forkClient.request(method, params)));
      const withinDeadline = async work => {
        let timer;
        const operation = Promise.resolve().then(work);
        try {
          return await Promise.race([operation, new Promise((_, reject) => {
            timer = setTimeout(() => reject(timeoutError()), Math.max(1, deadline - monotonic()));
          })]);
        } finally {
          clearTimeout(timer);
          // The production wrapper observes the signal and joins its children.
          if (controller.signal.aborted && !dependencies.withPinnedAnvil) await operation.catch(() => {});
        }
      };
      const tag = hex(snapshot.number);
      const checkHeader = b => {
        if (!b || b.hash?.toLowerCase() !== snapshot.hash.toLowerCase() || quantity(b.number) !== snapshot.number)
          throw new ReorgError('execution origin hash changed');
        if (quantity(b.timestamp) !== snapshot.timestamp || quantity(b.baseFeePerGas) !== snapshot.baseFeePerGas)
          throw new StaleError('execution origin context changed');
      };
      const checkOrigin = async request => {
        requireThat(quantity(await request('eth_chainId')) === 8453n, 'wrong-chain');
        const b = await request('eth_getBlockByNumber', [tag, false]);
        checkHeader(b);
        return b;
      };
      stage = 'origin-unavailable';
      const origin = await checkOrigin(upstream);
      stage = 'fork-unavailable';
      const result = await withinDeadline(() => openFork({ client: forkClient, settings, snapshot, signal: controller.signal }, async ({ url, request, reset }) => {
        // Authenticate the isolated peer before sending ANY mutation. Do not
        // use url for network access: the wrapper's bounded request owns it.
        const endpoint = new URL(url);
        requireThat(endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) &&
          !endpoint.username && !endpoint.password && typeof request === 'function', 'unsafe-fork-endpoint');
        const local = bounded(request, true);
        const stateDigest = async ({ ignorePendingMining = false } = {}) => {
          const dump = await local('anvil_dumpState');
          requireThat(validBytes(dump) && dump.length <= 8_388_610, 'state-fingerprint-unavailable');
          const bytes = Buffer.from(dump.slice(2), 'hex');
          let state;
          try {
            state = JSON.parse(bytes[0] === 31 ? gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }) : bytes);
          } catch { throw new Unavailable('state-fingerprint-unavailable'); }
          // The RPC serializes Rust maps in arbitrary key order.
          // Anvil's dump includes pending mining metadata that evm_revert does
          // not restore. The canonical header and pinned EVM context are checked
          // separately. Difficulty is replaced by PREVRANDAO on post-Merge Base.
          if (ignorePendingMining && state.block) {
            delete state.block.basefee;
            delete state.block.difficulty;
          }
          const canonical = JSON.stringify(state, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
          return `0x${createHash('sha256').update(canonical).digest('hex')}`;
        };
        const info = await local('anvil_nodeInfo');
        requireThat(info?.forkConfig, 'unauthenticated-fork');
        if (quantityLike(info.forkConfig.forkBlockNumber) !== snapshot.number ||
          (info.forkConfig.forkBlockHash !== undefined && info.forkConfig.forkBlockHash?.toLowerCase() !== snapshot.hash.toLowerCase())) {
          throw new ReorgError('execution fork origin changed');
        }
        // Some Anvil releases omit forkBlockHash in nodeInfo. Authenticate the
        // required hash independently via both the local and upstream headers.
        await checkOrigin(local);
        const originalHeader = await local('eth_getBlockByNumber', ['latest', false]);
        checkHeader(originalHeader);
        requireThat(hash(origin.stateRoot) && originalHeader.stateRoot === origin.stateRoot, 'origin-state-mismatch');
        const caller = addr(makeCaller());
        const protectedAddresses = [registry.morpho.address, ...Object.values(registry.tokens).map(t => t.address), ...registry.pools.map(p => p.address)].map(addr);
        requireThat(nonzero(caller) && !protectedAddresses.includes(caller), 'unsafe-local-caller');
        requireThat(await local('eth_getCode', [caller, tag]) === '0x' &&
          quantity(await local('eth_getTransactionCount', [caller, tag])) === 0n &&
          quantity(await local('eth_getBalance', [caller, tag])) === 0n, 'local-caller-collision');
        const executor = `0x${keccak256(rlpEncode([caller, 0n])).slice(-40)}`;
        requireThat(!protectedAddresses.includes(executor) && executor !== caller, 'executor-collision');
        requireThat(await local('eth_getCode', [executor, tag]) === '0x' &&
          quantity(await local('eth_getTransactionCount', [executor, tag])) === 0n &&
          quantity(await local('eth_getBalance', [executor, tag])) === 0n, 'executor-collision');
        const callUint = async (to, data, block = tag) => {
          const raw = await local('eth_call', [{ to, data }, block]);
          requireThat(typeof raw === 'string' && /^0x[0-9a-fA-F]{64}$/.test(raw), 'invalid-call-result');
          return decodeResult(['uint256'], raw)[0];
        };
        const balances = async () => Promise.all([registry.tokens.WETH.address, route.intermediateToken].map(token =>
          callUint(token, encodeCall('balanceOf(address)', [executor]))));
        requireThat((await balances()).every(b => b === 0n), 'nonzero-executor-inventory');
        requireThat(await callUint(registry.tokens.WETH.address, encodeCall('balanceOf(address)', [registry.morpho.address])) >= amountIn, 'insufficient-lender-liquidity');
        stage = 'executor-setup-unavailable';
        const originState = await stateDigest({ ignorePendingMining: true });
        const checkpoint = await local('evm_snapshot');
        const tip = settings.priorityFee.wei;
        const feeCap = snapshot.baseFeePerGas * 2n + tip;
        uint(feeCap);
        const funding = (SETUP_GAS_CAP + GAS_CAP) * feeCap + 10n ** 18n;
        uint(funding);
        const constructorArgs = [registry.morpho.address, registry.tokens.WETH.address, route.intermediateToken,
          route.firstPool.address, route.secondPool.address];
        const constructorData = artifact.creation + encodeParameters(Array(5).fill('address'), constructorArgs).slice(2);
        const verifyImmutables = async block => {
          for (const [i, getter] of ['caller', ...CONSTRUCTOR.map(name => name.slice(0, -1))].entries()) {
            if (!artifact.addressGetters.includes(getter)) continue;
            const actual = await callUint(executor, encodeCall(getter + '()', []), block);
            requireThat(actual === BigInt([caller, ...constructorArgs][i]), 'executor-immutable-mismatch');
          }
        };
        await local('anvil_setBalance', [caller, hex(funding)]);
        await local('anvil_impersonateAccount', [caller]);
        await local('evm_setAutomine', [false]);
        const setupHash = await local('eth_sendTransaction', [{ from: caller, data: constructorData,
          nonce: '0x0', gas: hex(SETUP_GAS_CAP), value: '0x0', maxFeePerGas: hex(feeCap), maxPriorityFeePerGas: hex(tip) }]);
        requireThat(hash(setupHash), 'invalid-setup-transaction');
        // Mine one setup block explicitly. Hash submission alone does not prove
        // that Anvil has imported the constructor transaction into a block.
        await local('evm_mine');
        const setupBlock = await local('eth_getBlockByNumber', ['latest', false]);
        requireThat(quantity(setupBlock?.number) === snapshot.number + 1n &&
          setupBlock.transactions?.includes(setupHash), 'executor-deployment-not-mined');
        const receipt = await local('eth_getTransactionReceipt', [setupHash]);
        requireThat(receipt?.status === '0x1' && addr(receipt.contractAddress) === executor &&
          receipt.transactionHash === setupHash && receipt.blockHash === setupBlock.hash &&
          addr(receipt.from) === caller, 'executor-deployment-failed');
        const code = await local('eth_getCode', [executor, 'latest']);
        checkRuntime(code, artifact);
        await verifyImmutables('latest');
        const storage = [];
        for (const slot of artifact.slots) {
          const value = await local('eth_getStorageAt', [executor, hex(slot), 'latest']);
          requireThat(hash(value), 'invalid-constructor-storage');
          storage.push([slot, value]);
        }
        // Throw away the deployment block and ALL its effects. Reinstall only
        // this executor's constructor result at the exact origin context. This
        // avoids quoting at N but estimating against a mined N+1 timestamp.
        requireThat(await local('evm_revert', [checkpoint]) === true, 'setup-revert-failed');
        await checkOrigin(local);
        if (await stateDigest({ ignorePendingMining: true }) !== originState) throw new StaleError('execution setup failed to restore origin state');
        if (reset) {
          // Anvil 1.9 evm_revert restores the header and accounts but leaves
          // the mined block's next-base-fee env in eth_call. Reset through the
          // same bridge and prove the EVM context again before measuring.
          await reset(local);
          await checkOrigin(local);
          if (await stateDigest({ ignorePendingMining: true }) !== originState) throw new StaleError();
        }
        await local('evm_setAutomine', [false]);
        // Fork headers retain Base's fee vault as miner, but the EVM
        // beneficiary defaults to Anvil's zero address.
        await local('anvil_setCoinbase', [originalHeader.miner]);
        await local('anvil_setBalance', [caller, hex(funding)]);
        await local('anvil_setNonce', [caller, '0x1']);
        await local('anvil_setCode', [executor, code]);
        await local('anvil_setNonce', [executor, '0x1']);
        for (const [slot, value] of storage) await local('anvil_setStorageAt', [executor, word(slot), value]);
        const [initialWethWei, initialIntermediate] = await balances();
        requireThat(initialWethWei === 0n && initialIntermediate === 0n, 'nonzero-executor-inventory');
        await verifyImmutables(tag);
        const tx = { chainId: 8453n, accessList: [], to: executor, nonce: 1n, gasLimit: GAS_CAP, maxFeePerGas: feeCap,
          maxPriorityFeePerGas: tip, value: 0n, data: encodeCall(EXECUTE, [
            amountIn, route.firstPool.address, route.secondPool.address, minFirstOut, minFinalOut,
          ]) };
        const rpcTx = () => ({ from: caller, to: tx.to, chainId: hex(tx.chainId), nonce: hex(tx.nonce), gas: hex(tx.gasLimit),
          maxFeePerGas: hex(tx.maxFeePerGas), maxPriorityFeePerGas: hex(tx.maxPriorityFeePerGas),
          value: '0x0', data: tx.data, type: '0x2', accessList: tx.accessList });
        const state = async (verifySetup = false) => {
          const header = await local('eth_getBlockByNumber', ['latest', false]);
          checkHeader(header);
          // Include context fields that affect execution, even if an RPC keeps
          // the original hash after an out-of-band timestamp/state edit.
          const values = [header, await local('eth_getCode', [executor, tag]),
            await local('eth_getBalance', [caller, tag]), await local('eth_getTransactionCount', [caller, tag]),
            await local('eth_getTransactionCount', [executor, tag]), await local('eth_getBalance', [executor, tag])];
          for (const [slot] of storage) values.push(await local('eth_getStorageAt', [executor, hex(slot), tag]));
          if (verifySetup) requireThat(values[1] === code && quantity(values[2]) === funding &&
            quantity(values[3]) === tx.nonce && quantity(values[4]) === 1n && quantity(values[5]) === 0n &&
            storage.every(([, value], i) => values[6 + i] === value), 'executor-setup-mismatch');
          return JSON.stringify(values);
        };
        requireThat(quantity(originalHeader.gasLimit) >= GAS_CAP, 'block-gas-limit');

        const context = await local('eth_call', [{ ...rpcTx(), to: undefined, data: CONTEXT_PROBE }, tag]);
        requireThat(typeof context === 'string' && /^0x[0-9a-fA-F]{448}$/.test(context) &&
          decodeResult(Array(7).fill('uint256'), context).every((value, i) =>
            value === [snapshot.number, snapshot.timestamp, snapshot.baseFeePerGas, 8453n,
              quantity(originalHeader.gasLimit), BigInt(originalHeader.miner), BigInt(originalHeader.mixHash)][i]), 'evm-origin-context-mismatch');
        const before = await state(true);
        stage = 'execution-or-repayment-failed';
        const simulate = async () => {
          const returned = await local('eth_call', [rpcTx(), tag]);
          requireThat(typeof returned === 'string' && /^0x[0-9a-fA-F]{64}$/.test(returned), 'invalid-after-repayment-result');
          const afterRepayWethWei = decodeResult(['uint256'], returned)[0];
          requireThat(afterRepayWethWei === quotedDeltaWethWei &&
            afterRepayWethWei + amountIn >= minFinalOut, 'quote-execution-return-mismatch');
          return afterRepayWethWei;
        };
        // Warm lazy fork reads through the complete real path before taking a
        // state fingerprint. No call commits balances or storage. If subsequent
        // cache growth changes the dump, fail closed rather than guessing.
        await simulate();
        const stateBefore = await stateDigest();
        const intrinsicGas = 21_000n + Buffer.from(tx.data.slice(2), 'hex').reduce(
          (total, byte) => total + (byte === 0 ? 4n : 16n), 0n);
        const gasUsed = quantity(await local('eth_estimateGas', [rpcTx(), tag]));
        requireThat(gasUsed >= intrinsicGas && gasUsed <= GAS_CAP, 'gas-out-of-bounds');
        tx.gasLimit = (gasUsed * (10_000n + BigInt(settings.gasSafetyMarginBps)) + 9_999n) / 10_000n;
        requireThat(tx.gasLimit <= GAS_CAP, 'gas-margin-exceeds-bound');
        // Check the exact FINAL envelope can complete, including repayment,
        // under its padded gas limit. eth_call and estimate never commit swaps.
        const afterRepayWethWei = await simulate();
        if (await state() !== before) throw new StaleError('execution simulation state changed');
        requireThat((await balances()).every(b => b === 0n), 'simulation-mutated-inventory');
        if (await stateDigest() !== stateBefore) throw new StaleError('execution fork state changed');
        await checkOrigin(upstream);
        fresh();
        return {
          gas: { gasUsed, source: 'pinnedEstimateGas', sourceBlockHash: snapshot.hash }, tx,
          provenance: { chainId: 8453, origin: snapshot, simulationBlock: originalHeader,
            from: caller, executor, route: structuredClone(route), amountIn,
            minFirstOut, minFinalOut, artifact: ARTIFACT,
            creationCodeHash: keccak256(artifact.creation), runtimeCodeHash: keccak256(code),
            constructorStorage: storage.map(([slot, value]) => ({ slot: word(slot), value })),
            setup: 'constructor-deploy-revert-reset-executor-only-install', callerFundingWei: funding,
            simulationStateHash: keccak256(bytesToHex(Buffer.from(before))),
            forkStateHash: stateBefore,
            forkStateHashAlgorithm: 'sha256-canonical-anvil-dumpState',
            gasIncludesIntrinsic: true, setupGasExcluded: true, estimateGasCeiling: GAS_CAP,
            serializedEnvelopeBytes: serializeEip1559(tx).length,
            envelopeSignature: 'placeholder-size-only', envelope: structuredClone(tx),
            initialWethWei, afterRepayWethWei, deltaWethWei: afterRepayWethWei - initialWethWei,
            quotedFinalOut: secondQuote.amountOut, quotedDeltaWethWei,
            gasSafetyMarginBps: settings.gasSafetyMarginBps, measuredAt: new Date(now()).toISOString() },
        };
      }));
      // Wrapper cleanup may take time; do not publish a sample that aged out.
      if (monotonic() >= deadline) throw timeoutError();
      await checkOrigin(upstream);
      fresh();
      return result;
    } catch (error) {
      if (pinFailure(error)) {
        // Preserve the error category, but never propagate peer error messages
        // or causes that may include an upstream URL or subprocess arguments.
        if (/stale/i.test(`${error?.name} ${error?.code} ${error?.kind}`)) throw new StaleError('execution snapshot or simulation state changed');
        throw new ReorgError('execution origin is no longer canonical');
      }
      // Do not include RPC/subprocess error strings: they may contain secrets.
      if (stage === 'execution-or-repayment-failed' && error?.minimumOutput) {
        const { leg, minimum } = error.minimumOutput;
        if (leg === 1n && minimum === minFirstOut) return incomplete('first-leg-minimum-output');
        if (leg === 2n && minimum === minFinalOut) return incomplete('second-leg-minimum-output');
      }
      if (error?.kind === 'local-rpc-timeout') return incomplete('measurement-timeout');
      if (error?.kind === 'archive-read-unavailable') return incomplete('archive-read-unavailable');
      return incomplete(error instanceof Unavailable ? error.reason : stage);
    }
  };
}

function quantityLike(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-fA-F]+|\d+)$/.test(value)) return BigInt(value);
  throw new Unavailable('invalid-fork-metadata');
}
