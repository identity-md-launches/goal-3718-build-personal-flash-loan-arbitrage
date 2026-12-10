// UNIT FIXTURE ONLY. Real Foundry/Anvil and FlashArb bytecode, synthetic
// tokens, lender and pools. Run after forge build --offline --extra-output storageLayout.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { encodeCall, encodeParameters, decodeResult } from '../../src/codec/index.mjs';
import { makeExecutionInputsProvider } from '../../src/execution.mjs';
import { withPinnedAnvil } from '../../src/fork/index.mjs';
import { localRequester } from '../../src/fork/local.mjs';
import { childProcess, deadline, scope } from '../../src/fork/process.mjs';
import { input, settings, registry as fixtureRegistry } from './fixtures.mjs';

const originAddress = '0x' + '11'.repeat(20);
const timeout = scope(15_000, 'Local unit fixture startup or setup timed out');
let ready;
const listening = new Promise(resolve => { ready = resolve; });
const upstream = childProcess('anvil', ['--host', '127.0.0.1', '--port', '0',
  '--chain-id', '8453', '--accounts', '0', '--disable-default-create2-deployer'], {
  onOutput(output) {
    const match = output.match(/Listening on (127\.0\.0\.1:\d+)\r?\n/);
    if (match) ready('http://' + match[1]);
  },
});
try {
  const url = await deadline(Promise.race([listening, upstream.done.then(({ failure }) => {
    throw failure ?? new Error('Local unit fixture did not start');
  })]), timeout.signal);
  const request = localRequester(url, timeout.signal, 2000);
  await request('anvil_setBalance', [originAddress, '0x56bc75e2d63100000']);
  await request('anvil_impersonateAccount', [originAddress]);
  await request('evm_setAutomine', [false]);
  const hex = value => '0x' + value.toString(16);
  const send = async (data, to) => {
    const hash = await request('eth_sendTransaction', [{ from: originAddress, data, to, gas: '0x4c4b40' }]);
    await request('evm_mine');
    const receipt = await request('eth_getTransactionReceipt', [hash]);
    assert.equal(receipt.status, '0x1');
    return receipt.contractAddress;
  };
  const deploy = async (name, types = [], args = []) => {
    const artifact = JSON.parse(await readFile('out/FlashArb.unit.t.sol/' + name + '.json', 'utf8'));
    return send(artifact.bytecode.object + encodeParameters(types, args).slice(2));
  };
  const weth = await deploy('UnitToken');
  const usdc = await deploy('UnitToken');
  const morpho = await deploy('UnitMorpho');
  const first = await deploy('UnitPool', ['address', 'address', 'uint256'], [weth, usdc, 2000n]);
  const second = await deploy('UnitPool', ['address', 'address', 'uint256'], [weth, usdc, 1100n]);
  await send(encodeCall('mint(address,uint256)', [morpho, 10000n]), weth);
  await send(encodeCall('mint(address,uint256)', [first, 2000n]), usdc);
  await send(encodeCall('mint(address,uint256)', [second, 1100n]), weth);

  const registry = structuredClone(fixtureRegistry);
  registry.tokens.WETH.address = weth;
  registry.tokens.USDC.address = usdc;
  registry.morpho.address = morpho;
  Object.assign(registry.pools[0], { address: first, token0: weth, token1: usdc });
  Object.assign(registry.pools[1], { address: second, token0: weth, token1: usdc });
  const origin = await request('eth_getBlockByNumber', ['latest', false]);
  const args = input();
  args.route = { tokenIn: weth, intermediateToken: usdc, firstPool: registry.pools[0], secondPool: registry.pools[1] };
  args.snapshot = { number: BigInt(origin.number), hash: origin.hash, timestamp: BigInt(origin.timestamp),
    baseFeePerGas: BigInt(origin.baseFeePerGas) };
  let fixtureReceipt;
  let fixtureEnvelope;
  const get = makeExecutionInputsProvider({ client: { request }, settings: {
    ...settings, requestTimeoutMs: 5000,
  }, registry }, {
    now: () => Number(args.snapshot.timestamp) * 1000,
    withPinnedAnvil: (options, callback) => withPinnedAnvil(options, async local => {
      const measured = await callback(local);
      // Separate unit-only receipt check in N+1. The returned measurement is
      // still the estimate for N. Nothing here connects to a public endpoint.
      const { tx, provenance } = measured;
      await local.request('anvil_impersonateAccount', [provenance.from]);
      const hash = await local.request('eth_sendTransaction', [{ from: provenance.from, to: tx.to,
        nonce: hex(tx.nonce), gas: hex(tx.gasLimit), maxFeePerGas: hex(tx.maxFeePerGas),
        maxPriorityFeePerGas: hex(tx.maxPriorityFeePerGas), value: '0x0', data: tx.data, type: '0x2', accessList: [] }]);
      await local.request('evm_mine');
      fixtureReceipt = await local.request('eth_getTransactionReceipt', [hash]);
      fixtureEnvelope = await local.request('eth_getTransactionByHash', [hash]);
      const balance = async (token, account) => decodeResult(['uint256'], await local.request('eth_call',
        [{ to: token, data: encodeCall('balanceOf(address)', [account]) }, 'latest']))[0];
      assert.equal(await balance(weth, tx.to), 100n);
      assert.equal(await balance(weth, morpho), 10000n);
      assert.equal(await balance(usdc, tx.to), 0n);
      return measured;
    }),
  });
  const result = await get(args);
  assert.ok(result.gas, `expected measurement: ${result.missing?.join(',')}`);
  assert.equal(result.gas.sourceBlockHash, args.snapshot.hash);
  assert.equal(result.provenance.simulationBlock.timestamp, origin.timestamp);
  assert.equal(result.provenance.afterRepayWethWei, 100n);
  assert.equal(result.provenance.constructorStorage.length, 6);
  assert.equal(fixtureReceipt.status, '0x1');
  assert.equal(BigInt(fixtureReceipt.blockNumber), args.snapshot.number + 1n);
  assert.equal(fixtureEnvelope.type, '0x2');
  assert.equal(BigInt(fixtureEnvelope.chainId), 8453n);
  assert.equal(fixtureEnvelope.from.toLowerCase(), result.provenance.from.toLowerCase());
  assert.equal(fixtureEnvelope.to.toLowerCase(), result.tx.to.toLowerCase());
  assert.equal(BigInt(fixtureEnvelope.nonce), result.tx.nonce);
  assert.equal(BigInt(fixtureEnvelope.gas), result.tx.gasLimit);
  assert.equal(BigInt(fixtureEnvelope.value), result.tx.value);
  assert.equal(BigInt(fixtureEnvelope.maxFeePerGas), result.tx.maxFeePerGas);
  assert.equal(BigInt(fixtureEnvelope.maxPriorityFeePerGas), result.tx.maxPriorityFeePerGas);
  assert.deepEqual(fixtureEnvelope.accessList, []);
  assert.equal(fixtureEnvelope.input, result.tx.data);
  const receiptGas = BigInt(fixtureReceipt.gasUsed);
  assert.ok(receiptGas > 21_000n && receiptGas <= result.tx.gasLimit);
  console.log(`PASS UNIT fixture: pinned estimate ${result.gas.gasUsed}, local N+1 receipt ${receiptGas}, ` +
    `${result.provenance.serializedEnvelopeBytes} bytes with placeholder signature. Synthetic markets.`);
} finally {
  timeout.dispose();
  await upstream.stop();
}
