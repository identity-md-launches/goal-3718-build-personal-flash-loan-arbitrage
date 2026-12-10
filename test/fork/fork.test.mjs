import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkOrigin, createArchiveReader } from '../../src/fork/bridge.mjs';
import { withPinnedAnvil } from '../../src/fork/index.mjs';
import { childProcess, deadline, scope } from '../../src/fork/process.mjs';
import { forkInputs, parseForkResult, unavailable } from '../../src/fork/result.mjs';
import { encodeCall } from '../../src/codec/index.mjs';
import { createClient } from '../../src/rpc/index.mjs';

// Labelled synthetic transport and parser data. These are not economic observations.
const address = digit => '0x' + digit.repeat(40);
const hash = digit => '0x' + digit.repeat(64);
const snapshot = { number: 42n, hash: hash('a') };
const header = { number: '0x2a', hash: snapshot.hash };
const expectedRef = { blockHash: snapshot.hash, requireCanonical: true };
const settings = { requestTimeoutMs: 2000 };

test('fork child receives the optional compiler override through the restricted environment', async t => {
  const original = process.env.FOUNDRY_SOLC;
  t.after(() => {
    if (original === undefined) delete process.env.FOUNDRY_SOLC;
    else process.env.FOUNDRY_SOLC = original;
  });
  const args = ['-e', 'console.log(JSON.stringify(process.env.FOUNDRY_SOLC ?? null))'];
  process.env.FOUNDRY_SOLC = '/fixture/solc-0.8.30';
  const configured = await childProcess(process.execPath, args).done;
  assert.equal(configured.code, 0);
  assert.equal(JSON.parse(configured.output), '/fixture/solc-0.8.30');
  delete process.env.FOUNDRY_SOLC;
  const unset = await childProcess(process.execPath, args).done;
  assert.equal(unset.code, 0);
  assert.equal(JSON.parse(unset.output), null);
});

function fixtureClient(maxRequests = 20) {
  let canonical = header;
  const calls = [];
  const client = createClient({
    url: 'https://example.invalid/private-fixture-credential', maxRps: 100, maxRequests,
    fetch: async (_url, { body }) => {
      const call = JSON.parse(body);
      calls.push(call);
      const result = {
        eth_chainId: '0x2105',
        eth_getBlockByNumber: canonical,
        eth_getBlockByHash: canonical,
        eth_getCode: '0x6000',
        eth_getBalance: '0x1',
        eth_getStorageAt: hash('0'),
        eth_getTransactionCount: '0x0',
      }[call.method];
      return Response.json({ jsonrpc: '2.0', id: call.id, result });
    },
  });
  return { client, calls, reorg: () => { canonical = { ...header, hash: hash('b') }; } };
}

const item = (id, method, params = []) => ({ jsonrpc: '2.0', id, method, params });

test('archive bridge counts each allowed item, pins state, and denies mutations and unpinned reads', async () => {
  const { client, calls } = fixtureClient();
  const reader = createArchiveReader({ client, snapshot });
  const replies = await reader.dispatch([
    item(1, 'eth_getCode', [address('1'), '0x2a']),
    item(2, 'eth_getBalance', [address('1'), 'latest']),
    item(3, 'eth_getTransactionCount', [address('1'), snapshot.hash]),
    item(4, 'eth_getStorageAt', [address('1'), '0x0', expectedRef]),
    item(5, 'eth_getBlockByHash', [snapshot.hash, false]),
    item(6, 'eth_getBlockByNumber', ['latest', false]),
    item(7, 'eth_sendRawTransaction', ['0x00']),
    item(8, 'anvil_setBalance', [address('1'), '0x0']),
    item(9, 'eth_call', []),
    item(10, 'eth_getBalance', [address('1'), 'pending']),
    item(11, 'eth_getBlockByNumber', ['0x2b', false]),
  ]);
  assert.deepEqual(replies.map(reply => reply.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(replies.slice(0, 6).map(reply => reply.result), ['0x6000', '0x1', '0x0', hash('0'), header, header]);
  assert.ok(replies.slice(6).every(reply => reply.error.code === -32601));
  assert.equal(client.stats().requests, 6);
  for (const call of calls.filter(call => !call.method.startsWith('eth_getBlock'))) {
    assert.deepEqual(call.params.at(-1), expectedRef);
  }
  assert.deepEqual(calls.find(call => call.method === 'eth_getBlockByNumber').params, ['0x2a', false]);
  assert.match(reader.failure(), /outside the pinned block/);
  reader.close();
  const afterClose = await reader.dispatch(item(12, 'eth_getCode', [address('1'), '0x2a']));
  assert.equal(afterClose.error.code, -32000);
  assert.equal(client.stats().requests, 6);
});

test('archive bridge rejects stale historical header ranges and malformed canonical references', async () => {
  const { client, calls } = fixtureClient();
  const reader = createArchiveReader({ client, snapshot: { ...snapshot, number: 300n } });
  for (const reply of await reader.dispatch([
    item(1, 'eth_getBlockByNumber', ['0x2b', false]),
    item(2, 'eth_getBalance', [address('1'), { ...expectedRef, requireCanonical: 'true' }]),
  ])) assert.equal(reply.error.code, -32601);
  assert.equal(calls.length, 0);
});

test('archive work shares the existing invocation cap', async () => {
  const { client, calls } = fixtureClient(2);
  await client.request('eth_chainId', []);
  const reader = createArchiveReader({ client, snapshot });
  const [code, balance] = await reader.dispatch([
    item(1, 'eth_getCode', [address('1'), '0x2a']),
    item(2, 'eth_getBalance', [address('1'), '0x2a']),
  ]);
  assert.equal(code.result, '0x6000');
  assert.equal(balance.error.message, 'Invocation RPC request cap reached');
  assert.equal(client.stats().requests, 2);
  assert.equal(calls.length, 2);
});

test('archive error details cannot leave the bridge', async () => {
  const reader = createArchiveReader({
    client: { request() { throw new Error('https://example.invalid/secret-fixture'); } },
    snapshot,
  });
  const response = await reader.dispatch(item(1, 'eth_getCode', [address('1'), '0x2a']));
  assert.deepEqual(response.error, {
    code: -32000, message: 'Archive read failed through the invocation RPC client',
  });
});

test('origin checks fail on a changed hash and on an incorrect height with the same hash', async () => {
  const { client, reorg } = fixtureClient();
  await checkOrigin(client.request, snapshot, 'Upstream');
  reorg();
  await assert.rejects(checkOrigin(client.request, snapshot, 'Upstream'), /height or hash changed/);
  await assert.rejects(checkOrigin(client.request, { ...snapshot, number: 41n }, 'Anvil origin'), /height or hash changed/);
});

test('origin checks bind timestamp and base fee to quote context', async () => {
  const request = (method, params) => method === 'eth_chainId' ? '0x2105' :
    { ...header, baseFeePerGas: '0xa', timestamp: '0x123' };
  await checkOrigin(request, { ...snapshot, timestamp: 291n, baseFeePerGas: 10n }, 'Upstream');
  await assert.rejects(checkOrigin(request, { ...snapshot, timestamp: 292n }, 'Upstream'), /context changed/);
});

test('managed fork checks both origins, rejects a reorg, and closes the child after callback completion', {
  skip: process.env.FLASHSCAN_TEST_LOOPBACK !== '1' && 'Set FLASHSCAN_TEST_LOOPBACK=1 where loopback sockets are permitted',
}, async () => {
  const oldPath = process.env.PATH;
  process.env.PATH = fileURLToPath(new URL('./fixtures', import.meta.url)) + ':' + oldPath;
  try {
    for (const changeHeader of [false, true]) {
      const { client, calls, reorg } = fixtureClient();
      let localUrl;
      const result = withPinnedAnvil({ client, settings, snapshot }, async ({ url, request }) => {
        localUrl = url;
        assert.equal(await request('eth_getCode', [address('1'), 'latest']), '0x6000');
        assert.equal(await request('anvil_setBalance', [address('1'), '0x1']), address('1'));
        if (changeHeader) reorg();
        return 'fixture result';
      });
      if (changeHeader) await assert.rejects(result, /Upstream pinned block height or hash changed/);
      else assert.equal(await result, 'fixture result');
      assert.equal(calls.filter(call => call.method === 'eth_getBlockByNumber').length, 3);
      assert.equal(client.stats().byMethod.anvil_setBalance, undefined);
      assert.ok(localUrl);
      await assert.rejects(fetch(localUrl));
    }

    const controller = new AbortController();
    let interruptedUrl;
    const stopped = withPinnedAnvil({ client: fixtureClient().client, settings, snapshot, signal: controller.signal },
      ({ url }) => {
        interruptedUrl = url;
        controller.abort(new Error('fixture caller cancelled'));
        return new Promise(() => {});
      });
    await assert.rejects(stopped, /fixture caller cancelled/);
    assert.ok(interruptedUrl);
    await assert.rejects(fetch(interruptedUrl));
  } finally {
    process.env.PATH = oldPath;
  }
});

const registry = {
  chainId: 8453, morpho: { wethFlashLoanFeeBps: 0 },
  tokens: { WETH: { address: address('1') }, USDC: { address: address('2') } },
  pools: [
    { address: address('3'), venue: 'uniswapV3', token0: address('1'), token1: address('2') },
    { address: address('4'), venue: 'slipstream', token0: address('2'), token1: address('1') },
  ],
};
const quote = {
  kind: 'quote', chainId: 8453, snapshot, firstPool: address('4'), secondPool: address('3'),
  intermediateToken: address('2'), amountInWei: 100n,
  firstQuote: { amountOut: 50n }, secondQuote: { amountOut: 101n },
};
const inputs = forkInputs(registry, quote);
const repaid = {
  schemaVersion: 1, chainId: 8453, ...inputs.identity, status: 'repaid',
  initialWethWei: '0', afterRepayWethWei: '1', deltaWethWei: '1', gasUsed: null, gasSource: null, error: null,
};
const line = result => '  FLASHSCAN_FORK_RESULT ' + JSON.stringify(result);

test('quote reconstruction preserves pool order and floors final minimum at principal', () => {
  assert.equal(inputs.identity.firstPool, quote.firstPool);
  assert.equal(inputs.minFirstOut, 50n);
  assert.equal(inputs.minFinalOut, 101n);
  assert.equal(forkInputs(registry, { ...quote, secondQuote: { amountOut: 99n } }).minFinalOut, 100n);
  assert.equal(forkInputs(registry, quote, 3n).minFinalOut, 103n);
  assert.throws(() => forkInputs(registry, { ...quote, secondPool: quote.firstPool }), /verified Base round trip/);
});

test('parser verifies a single result and validates identity and actual repayment balance', () => {
  assert.deepEqual(parseForkResult('Logs:\n' + line(repaid) + '\n', inputs), repaid);
  assert.deepEqual(parseForkResult(line({ ...repaid, blockHash: '0x' + 'A'.repeat(64) }), inputs), repaid);
  assert.throws(() => parseForkResult([line(repaid), line(repaid)].join('\n'), inputs), /Invalid or missing/);
  for (const patch of [
    { blockNumber: '43' }, { blockHash: hash('b') }, { firstPool: quote.secondPool },
    { amountInWei: '101' }, { deltaWethWei: '2' }, { status: 'profitable' },
    { afterRepayWethWei: '0', deltaWethWei: '0' },
    { afterRepayWethWei: '2', deltaWethWei: '2' },
    { initialWethWei: '5', afterRepayWethWei: '6', deltaWethWei: '1' },
    { minFirstOut: '49' }, { minFinalOut: '100' }, { quotedFinalOut: '102' },
  ]) assert.throws(() => parseForkResult(line({ ...repaid, ...patch }), inputs), /Invalid or missing/);
  assert.throws(() => parseForkResult(line(repaid), forkInputs(registry, quote, 3n)), /Invalid or missing/);
  assert.equal(parseForkResult(line({ ...repaid, gasUsed: '100', gasSource: 'forkTransaction' }), inputs).gasUsed, null);
});

test('collects a labelled harness marker from a subprocess', async () => {
  const child = childProcess(process.execPath, ['-e', 'console.log(process.argv[1])', line(repaid)]);
  const timeout = scope(3000, 'Fixture did not emit a result');
  try {
    const result = await deadline(child.done, timeout.signal);
    assert.equal(result.code, 0);
    assert.deepEqual(parseForkResult(result.output, inputs), repaid);
  } finally {
    timeout.dispose();
    await child.stop();
  }
});

test('repayment failure differs from unavailable evidence and child diagnostics are redacted', () => {
  const reverted = { ...repaid, status: 'reverted', afterRepayWethWei: null, deltaWethWei: null };
  assert.match(parseForkResult(line({ ...reverted, error: 'InsufficientRepayment()' }), inputs).error, /insufficient WETH/);
  assert.equal(parseForkResult(line({ ...reverted, error: 'secret-fixture' }), inputs).error,
    'Pinned executor reverted in the harness');
  assert.equal(unavailable(inputs.identity, quote, Error('secret-fixture')).status, 'unavailable');
  assert.equal(unavailable(inputs.identity, quote, Error('secret-fixture')).error, 'Local fork wrapper failed');
});

test('merged Solidity MinimumOutput marker reports safe observed values', () => {
  const minimum = encodeCall('MinimumOutput(uint8,uint256,uint256)', [2n, 99n, inputs.minFinalOut]);
  const marker = { ...repaid, status: 'reverted', afterRepayWethWei: null, deltaWethWei: null,
    error: 'execute reverted: ' + minimum };
  assert.equal(parseForkResult(line(marker), inputs).error, 'Swap leg 2 returned 99 below minimum 101');
  assert.equal(parseForkResult(line({ ...marker, error: marker.error + '00' }), inputs).error,
    'Pinned executor reverted in the harness');
});

test('timeout stops a subprocess even if it ignores TERM', async () => {
  let ready;
  const listening = new Promise(resolve => { ready = resolve; });
  const child = childProcess(process.execPath, [
    '-e', "process.on('SIGTERM', () => {}); console.log('fixture ready'); setInterval(() => {}, 1000)",
  ], { onOutput: output => { if (output.includes('fixture ready')) ready(); } });
  const startup = scope(3000, 'Fixture startup timed out');
  try {
    await deadline(listening, startup.signal);
    const timeout = scope(25, 'Fixture timed out');
    try { await assert.rejects(deadline(child.done, timeout.signal), /Fixture timed out/); }
    finally { timeout.dispose(); }
  } finally {
    startup.dispose();
    await child.stop();
  }
  assert.equal((await child.done).signal, 'SIGKILL');
});
