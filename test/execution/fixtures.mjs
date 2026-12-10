// OFFLINE UNIT-TEST PEER FIXTURES. No real swaps or economic evidence.
import { encodeParameters, decodeCall, keccak256, rlpEncode } from '../../src/codec/index.mjs';
export const address = n => `0x${n.toString(16).padStart(40, '0')}`;
export const hash = n => `0x${n.toString(16).padStart(64, '0')}`;
const quantity = n => `0x${n.toString(16)}`;
export const caller = address(100);
export const executor = `0x${keccak256(rlpEncode([caller, 0n])).slice(-40)}`;
export const snapshot = { number: 100n, hash: hash(100), timestamp: 1_800_000_000n, baseFeePerGas: 100n };
export const settings = { loanSizesWei: [1000n, 2000n], minNetMarginWei: 10n, priorityFee: { mode: 'fixed', wei: 2n },
  gasSafetyMarginBps: 2000, requestTimeoutMs: 100, maxSnapshotAgeSeconds: 30 };
const token = n => ({ address: address(n), decimals: 18, evidenceRefs: ['unit-fixture'] });
export const registry = { schemaVersion: 1, chainId: 8453,
  tokens: { WETH: token(1), USDC: token(2), cbBTC: token(3) },
  morpho: { address: address(4), wethFlashLoanFeeBps: 0 },
  pools: [
    { address: address(5), token0: address(1), token1: address(2), venue: 'uniswapV3', fee: 500, evidenceRefs: ['unit-fixture'] },
    { address: address(6), token0: address(2), token1: address(1), venue: 'slipstream', tickSpacing: 10, evidenceRefs: ['unit-fixture'] },
  ],
};
export const artifact = {
  abi: [{ type: 'constructor', inputs: ['morpho_', 'weth_', 'intermediate_', 'firstPool_', 'secondPool_'].map(name => ({ type: 'address', name })) },
    { type: 'function', name: 'execute', inputs: ['uint256', 'address', 'address', 'uint256', 'uint256'].map(type => ({ type })),
      outputs: [{ type: 'uint256' }], stateMutability: 'nonpayable' }],
  bytecode: { object: '0x60606040' }, deployedBytecode: { object: '0x6060604052', immutableReferences: {} },
  storageLayout: { storage: [{ slot: '0', offset: 0, type: 't_uint256' }], types: { t_uint256: { encoding: 'inplace', numberOfBytes: '32' } } },
};
export function input() {
  return structuredClone({ route: { tokenIn: address(1), intermediateToken: address(2), firstPool: registry.pools[0], secondPool: registry.pools[1] },
    snapshot, amountIn: 1000n, firstQuote: { amountOut: 2000n }, secondQuote: { amountOut: 1100n } });
}
export function fixture(options = {}) {
  const calls = [];
  let block = { number: '0x64', hash: snapshot.hash, timestamp: quantity(snapshot.timestamp), baseFeePerGas: '0x64',
    stateRoot: hash(101), gasLimit: quantity(30_000_000n), parentHash: hash(99), mixHash: hash(42), miner: address(50), extraData: '0x' };
  let code = new Map(), balances = new Map(), nonces = new Map(), storage = new Map();
  let checkpoint;
  let estimates = 0, upstreamReads = 0, forkRuns = 0, cleaned = 0;
  const client = { request: async (method, params) => {
    calls.push({ side: 'upstream', method, params });
    if (method === 'eth_chainId') return options.wrongChain ? '0x1' : '0x2105';
    if (method === 'eth_getBlockByNumber') {
      upstreamReads++;
      return { ...block, number: '0x64', hash: options.badOrigin || (options.reorgAfter && upstreamReads >= options.reorgAfter) ? hash(999) : snapshot.hash,
        timestamp: quantity(snapshot.timestamp), stateRoot: hash(101) };
    }
    throw Error('unexpected upstream method');
  } };
  const request = async (method, params = []) => {
    calls.push({ side: 'local', method, params: structuredClone(params) });
    if (options.timeoutMethod === method) return new Promise(() => {});
    if (options.failMethod === method) throw Error('fixture RPC failure https://secret.invalid/API-SECRET');
    switch (method) {
      case 'anvil_nodeInfo': return { forkConfig: { forkBlockNumber: 100, forkBlockHash: options.noForkMetadataHash ? undefined : options.badForkInfo ? hash(999) : snapshot.hash } };
      case 'anvil_dumpState': return `0x${Buffer.from(JSON.stringify({ code: [...code], balances: [...balances], nonces: [...nonces], storage: [...storage] })).toString('hex')}`;
      case 'eth_chainId': return '0x2105';
      case 'eth_getBlockByNumber': return { ...block, hash: options.badLocalHash ? hash(999) : block.hash };
      case 'eth_getCode': return code.get(params[0]) ?? '0x';
      case 'eth_getBalance': return balances.get(params[0]) ?? '0x0';
      case 'eth_getTransactionCount': return nonces.get(params[0]) ?? '0x0';
      case 'eth_getStorageAt': return storage.get(params[0]) ?? hash(0);
      case 'anvil_setBalance': balances.set(...params); return null;
      case 'anvil_setNonce': nonces.set(...params); return null;
      case 'anvil_setCode': code.set(...params); return null;
      case 'anvil_setStorageAt': storage.set(params[0], params[2]); return null;
      case 'anvil_setCoinbase': case 'evm_setAutomine': case 'anvil_impersonateAccount': return null;
      case 'evm_snapshot': checkpoint = { block: { ...block }, code: new Map(code), balances: new Map(balances), nonces: new Map(nonces), storage: new Map(storage) }; return '0x1';
      case 'evm_revert':
        if (options.failedRevert) return false;
        ({ block, code, balances, nonces, storage } = checkpoint);
        if (options.partialRevert) storage.set(registry.pools[0].address, hash(10));
        return true;
      case 'eth_sendTransaction':
        code.set(executor, options.badRuntime ? '0x6160604052' : artifact.deployedBytecode.object);
        storage.set(executor, hash(7));

        return hash(500);
      case 'evm_mine':
        block = { ...block, number: '0x65', hash: hash(200), timestamp: quantity(snapshot.timestamp + 2n),
          transactions: [hash(500)] };
        return '0x0';
      case 'eth_getTransactionReceipt': return { status: options.deployFailure ? '0x0' : '0x1',
        contractAddress: executor, transactionHash: hash(500), blockHash: block.hash, from: caller };
      case 'eth_estimateGas':
        estimates++;
        if (options.failedRepayment) throw Error('TRANSFER_FROM_REVERTED https://secret.invalid/API-SECRET');
        if (options.changedTimestamp) block.timestamp = quantity(snapshot.timestamp + 1n);
        if (options.changedState) storage.set(executor, hash(8));
        if (options.changedPoolState) storage.set(registry.pools[0].address, hash(8));
        if (options.changedHeader) block.extraData = '0x01';
        return quantity(options.gasUsed ?? 200_001n);
      case 'eth_call': {
        const tx = params[0];
        if (!tx.to) return encodeParameters(Array(7).fill('uint256'), [
          snapshot.number, snapshot.timestamp, snapshot.baseFeePerGas, 8453n, 30_000_000n,
          options.badCoinbase ? 0n : 50n, 42n,
        ]);
        if (tx.to === executor) {
          decodeCall('execute(uint256,address,address,uint256,uint256)', tx.data);
          return encodeParameters(['uint256'], [estimates && options.finalReturnedBalance !== undefined
            ? options.finalReturnedBalance : options.returnedBalance ?? 100n]);
        }
        const [account] = decodeCall('balanceOf(address)', tx.data);
        const value = account.toLowerCase() === address(4) ? (options.liquidity ?? 10_000n) : (options.initialInventory ?? 0n);
        return encodeParameters(['uint256'], [value]);
      }
      default: throw Error(`unexpected local method ${method}`);
    }
  };
  const dependencies = {
    now: () => Number(snapshot.timestamp) * 1000,
    makeCaller: () => caller,
    loadArtifact: async () => {
      if (options.missingArtifact) throw Object.assign(Error('missing'), { code: 'ENOENT' });
      return structuredClone(options.artifact ?? artifact);
    },
    withPinnedAnvil: async (args, fn) => {
      forkRuns++;
      if (options.missingTools) throw Object.assign(Error('spawn anvil ENOENT'), { code: 'ENOENT' });
      code = new Map(); balances = new Map(); nonces = new Map(); storage = new Map();
      try { return await fn({ url: options.url ?? 'http://127.0.0.1:12345', request }); }
      finally { cleaned++; }
    },
  };
  return { client, dependencies, calls, stats: () => ({ estimates, upstreamReads, forkRuns, cleaned }) };
}
