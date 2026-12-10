import test from 'node:test';
import assert from 'node:assert/strict';
import { makeExecutionInputsProvider } from '../../src/execution.mjs';
import { decodeCall, decodeResult } from '../../src/codec/index.mjs';
import { fixture, input, settings, registry, artifact, snapshot, caller, executor } from './fixtures.mjs';

function provider(options, config = settings) {
  const f = fixture(options);
  return { ...f, get: makeExecutionInputsProvider({ client: f.client, settings: config, registry }, f.dependencies) };
}
const missing = (value, reason) => {
  assert.deepEqual(value, { gas: null, tx: null, incomplete: true, missing: [`execution:${reason}`] });
};

test('UNIT fixture: full gas, exact envelope and constructor; no public writes', async () => {
  const f = provider();
  const sample = await f.get(input());
  assert.deepEqual(sample.gas, { gasUsed: 200_001n, source: 'pinnedEstimateGas', sourceBlockHash: snapshot.hash });
  assert.equal(sample.tx.gasLimit, 240_002n);
  assert.equal(sample.tx.to, executor);
  assert.equal(sample.tx.nonce, 1n);
  assert.equal(sample.tx.value, 0n);
  assert.equal(sample.tx.maxFeePerGas, 202n);
  assert.equal(sample.tx.maxPriorityFeePerGas, 2n);
  assert.deepEqual(decodeCall('execute(uint256,address,address,uint256,uint256)', sample.tx.data).map(v => typeof v === 'string' ? v.toLowerCase() : v),
    [1000n, registry.pools[0].address, registry.pools[1].address, 2000n, 1100n]);
  assert.deepEqual(sample.provenance.envelope, sample.tx);
  assert.equal(sample.provenance.initialWethWei, 0n);
  assert.equal(sample.provenance.afterRepayWethWei, 100n);
  assert.equal(sample.provenance.deltaWethWei, 100n);
  assert.equal(sample.provenance.quotedFinalOut, 1100n);
  const setup = f.calls.find(c => c.method === 'eth_sendTransaction');
  assert.equal(setup.side, 'local');
  assert.equal(setup.params[0].from, caller);
  assert.deepEqual(decodeResult(Array(5).fill('address'), `0x${setup.params[0].data.slice(artifact.bytecode.object.length)}`).map(v => v.toLowerCase()),
    [registry.morpho.address, registry.tokens.WETH.address, registry.tokens.USDC.address, registry.pools[0].address, registry.pools[1].address]);
  const estimate = f.calls.find(c => c.method === 'eth_estimateGas');
  assert.equal(estimate.params[1], '0x64');
  assert.equal(estimate.params[0].data, sample.tx.data);
  assert.equal(estimate.params[0].from, sample.provenance.from);
  const finalCall = f.calls.findLast(c => c.method === 'eth_call' && c.params[0].to === executor);
  assert.equal(finalCall.params[0].gas, '0x3a982');
  assert.equal(finalCall.params[1], '0x64');
  assert.equal(sample.provenance.simulationBlock.timestamp, `0x${snapshot.timestamp.toString(16)}`);
  assert.equal(sample.provenance.constructorStorage[0].value.endsWith('07'), true);
  assert.equal(sample.provenance.gasIncludesIntrinsic, true);
  assert.equal(sample.provenance.setupGasExcluded, true);
  assert.equal(f.calls.filter(c => c.method === 'eth_sendTransaction').length, 1);
  assert.ok(f.calls.filter(c => c.side === 'upstream').every(c => ['eth_chainId', 'eth_getBlockByNumber'].includes(c.method)));
  assert.equal(sample.tx.chainId, 8453n);
  assert.deepEqual(sample.tx.accessList, []);
  assert.ok(sample.provenance.serializedEnvelopeBytes > 164);
  assert.equal(f.calls.find(c => c.method === 'anvil_setCoinbase').side, 'local');
  assert.ok(f.calls.filter(c => /^anvil_set(?:Balance|Nonce|Code|StorageAt)$/.test(c.method)).every(c => [caller, executor].includes(c.params[0])));
  assert.equal(f.stats().cleaned, 1);
});

for (const [label, options] of [
  ['incorrect source hash', { badOrigin: true }], ['incorrect local hash', { badLocalHash: true }],
  ['source reorg after estimate', { reorgAfter: 2 }], ['source reorg after wrapper cleanup', { reorgAfter: 3 }],
  ['bad fork metadata hash', { badForkInfo: true }],
]) test(`UNIT fixture: ${label} propagates ReorgError`, async () => {
  const f = provider(options);
  await assert.rejects(f.get(input()), { name: 'ReorgError' });
});

for (const [label, options] of [
  ['changed timestamp', { changedTimestamp: true }], ['changed storage', { changedState: true }],
  ['changed simulation header', { changedHeader: true }],
  ['changed pool storage without changed header', { changedPoolState: true }],
  ['setup restoration leaves pool storage behind', { partialRevert: true }],
]) test(`UNIT fixture: ${label} invalidates measurement`, async () => {
  const f = provider(options);
  await assert.rejects(f.get(input()), { name: 'StaleError' });
});

for (const [label, options, reason] of [
  ['failed repayment', { failedRepayment: true }, 'execution-or-repayment-failed'],
  ['missing Anvil tool', { missingTools: true }, 'fork-unavailable'],
  ['missing offline artifact', { missingArtifact: true }, 'artifact-unavailable'],
  ['remote mutation endpoint', { url: 'https://mainnet.base.org' }, 'unsafe-fork-endpoint'],
  ['nonzero executor inventory', { initialInventory: 1n }, 'nonzero-executor-inventory'],
  ['insufficient lender balance', { liquidity: 999n }, 'insufficient-lender-liquidity'],
  ['deployment reverted', { deployFailure: true }, 'executor-deployment-failed'],
  ['deployment runtime mismatch', { badRuntime: true }, 'deployed-code-mismatch'],
  ['snapshot restore fails', { failedRevert: true }, 'setup-revert-failed'],
  ['incorrect EVM beneficiary with the correct RPC header', { badCoinbase: true }, 'evm-origin-context-mismatch'],
  ['gas is not full intrinsic gas', { gasUsed: 20_999n }, 'gas-out-of-bounds'],
  ['gas exceeds bound', { gasUsed: 5_000_001n }, 'gas-out-of-bounds'],
  ['gas margin exceeds bound', { gasUsed: 4_900_000n }, 'gas-margin-exceeds-bound'],
  ['warm call falls short of quoted return', { returnedBalance: 99n }, 'quote-execution-return-mismatch'],
  ['final padded call exceeds quoted return', { finalReturnedBalance: 101n }, 'quote-execution-return-mismatch'],
  ['final padded call falls short despite clearing configured margin', { finalReturnedBalance: 99n }, 'quote-execution-return-mismatch'],
  ['RPC timeout', { timeoutMethod: 'eth_estimateGas' }, 'measurement-timeout'],
]) test(`UNIT fixture: ${label} is identifiable incomplete`, async () => {
  const f = provider(options);
  const result = await f.get(input());
  missing(result, reason);
  assert.doesNotMatch(JSON.stringify(result), /API-SECRET|secret.invalid/);
  if (label === 'RPC timeout') {
    assert.equal(f.calls.at(-1).method, 'eth_estimateGas');
    assert.equal(f.stats().cleaned, 1);
  }
});

test('UNIT fixture: malformed ABI and dynamic constructor storage fail closed', async () => {
  const badAbi = structuredClone(artifact);
  badAbi.abi[1].inputs[1].type = 'uint256';
  missing(await provider({ artifact: badAbi }).get(input()), 'artifact-abi-mismatch');
  const wrongConstructorOrder = structuredClone(artifact);
  [wrongConstructorOrder.abi[0].inputs[0], wrongConstructorOrder.abi[0].inputs[1]] =
    [wrongConstructorOrder.abi[0].inputs[1], wrongConstructorOrder.abi[0].inputs[0]];
  missing(await provider({ artifact: wrongConstructorOrder }).get(input()), 'artifact-abi-mismatch');
  const dynamic = structuredClone(artifact);
  dynamic.storageLayout.types.t_uint256.encoding = 'mapping';
  missing(await provider({ artifact: dynamic }).get(input()), 'unsupported-constructor-storage');
  const absent = structuredClone(artifact);
  delete absent.storageLayout;
  missing(await provider({ artifact: absent }).get(input()), 'missing-storage-layout');
});

test('UNIT fixture: authenticate header when Anvil metadata omits its optional hash', async () => {
  assert.ok((await provider({ noForkMetadataHash: true }).get(input())).gas);
});

test('UNIT fixture: exact registry route and configured bigint size are required before fork', async () => {
  for (const change of [
    i => { i.route.firstPool.fee = 3000; }, i => { i.route.secondPool.token0 = registry.tokens.cbBTC.address; },
    i => { i.route.secondPool = i.route.firstPool; }, i => { i.route.firstPool.venue = 'slipstream'; },
    i => { i.route.tokenIn = registry.tokens.USDC.address; }, i => { i.amountIn = 1001n; },
    i => { i.amountIn = 1000; }, i => { i.snapshot.baseFeePerGas = null; },
  ]) {
    const f = provider(), args = input(); change(args);
    assert.equal((await f.get(args)).incomplete, true);
    assert.equal(f.stats().forkRuns, 0);
  }
});

test('UNIT fixture: gross-ineligible quote avoids artifact, RPC and fork work', async () => {
  const f = provider({ missingArtifact: true }), args = input(); args.secondQuote.amountOut = 1009n;
  missing(await f.get(args), 'gross-below-margin');
  assert.equal(f.calls.length, 0);
});

test('UNIT fixture: stale and future input errors propagate', async () => {
  for (const seconds of [-31n, 3n]) {
    const f = provider(), args = input(); args.snapshot.timestamp += seconds;
    await assert.rejects(f.get(args), { name: 'StaleError' });
    assert.equal(f.calls.length, 0);
  }
});

test('UNIT fixture: each call uses a new fork, never cached gas', async () => {
  const f = provider();
  assert.ok((await f.get(input())).gas);
  assert.ok((await f.get(input())).gas);
  assert.equal(f.stats().forkRuns, 2);
  assert.equal(f.stats().estimates, 2);
});

test('UNIT fixture: peer pin errors retain category without credential-bearing text', async () => {
  for (const name of ['ReorgError', 'StaleError']) {
    const f = fixture();
    f.dependencies.withPinnedAnvil = async () => { throw Object.assign(Error('https://secret.invalid/API-SECRET'), { name }); };
    const get = makeExecutionInputsProvider({ client: f.client, settings, registry }, f.dependencies);
    await assert.rejects(get(input()), error => {
      assert.equal(error.name, name);
      assert.doesNotMatch(error.message, /API-SECRET|secret.invalid/);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test('UNIT fixture: wrapper startup has a deadline and cannot dispatch after it', async () => {
  const f = fixture();
  let delayedCallback, peerClient;
  f.dependencies.withPinnedAnvil = async ({ client }, fn) => {
    peerClient = client;
    delayedCallback = fn;
    return new Promise(() => {});
  };
  const get = makeExecutionInputsProvider({ client: f.client, settings: { ...settings, requestTimeoutMs: 5 }, registry }, f.dependencies);
  missing(await get(input()), 'measurement-timeout');
  const count = f.calls.length;
  await assert.rejects(peerClient.request('eth_chainId'), /measurement-budget/);
  await assert.rejects(delayedCallback({ url: 'http://127.0.0.1:12345', request: async () => assert.fail('late RPC dispatched') }), /measurement-budget/);
  assert.equal(f.calls.length, count);
});

test('UNIT fixture: wrapper cannot submit a transaction to upstream', async () => {
  for (const batched of [false, true]) {
    const f = fixture();
    f.dependencies.withPinnedAnvil = async ({ client }) => batched
      ? client.batch([{ method: 'eth_sendTransaction', params: [{}] }])
      : client.request('eth_sendTransaction', [{}]);
    const get = makeExecutionInputsProvider({ client: f.client, settings, registry }, f.dependencies);
    missing(await get(input()), 'upstream-write-refused');
    assert.ok(f.calls.every(c => c.method !== 'eth_sendTransaction'));
  }
});

test('UNIT fixture: a successful callback cannot publish gas after teardown exhausts the deadline', async () => {
  const f = fixture();
  const open = f.dependencies.withPinnedAnvil;
  f.dependencies.withPinnedAnvil = async (args, fn) => {
    const sample = await open(args, fn);
    assert.ok(sample.gas);
    if (!args.signal.aborted) {
      await new Promise(resolve => args.signal.addEventListener('abort', resolve, { once: true }));
    }
    return sample;
  };
  const get = makeExecutionInputsProvider({ client: f.client, settings: { ...settings, requestTimeoutMs: 60 }, registry }, f.dependencies);
  missing(await get(input()), 'measurement-timeout');
  assert.equal(f.stats().cleaned, 1);
  assert.equal(f.stats().estimates, 1);
  assert.equal(f.stats().upstreamReads, 2);
});

test('UNIT fixture: local verification does not spend the upstream archive-read ceiling', async () => {
  const f = fixture();
  const open = f.dependencies.withPinnedAnvil;
  f.dependencies.withPinnedAnvil = async (args, fn) => {
    for (let i = 0; i < 220; i++) await args.client.request('eth_chainId', []);
    return open(args, fn);
  };
  const get = makeExecutionInputsProvider({ client: f.client, settings, registry }, f.dependencies);
  assert.ok((await get(input())).gas);
  assert.ok(f.calls.length > 256);
});
