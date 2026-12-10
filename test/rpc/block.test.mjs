import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, callAt, callAtHash, getPinnedBlock, assertCanonical, assertFresh, parseQuantity,
  RpcError, ReorgError, StaleError, FutureBlockError } from '../../src/rpc/index.mjs';

// LABELLED UNIT FIXTURES: synthetic complete headers, not Base economic evidence.
const HASH = `0x${'ab'.repeat(32)}`, OTHER = `0x${'cd'.repeat(32)}`;
const block = (hash = HASH) => ({ number: '0x10', hash, parentHash: OTHER, timestamp: '0x3e8', baseFeePerGas: '0x2' });
const snapshot = { number: 16n, hash: HASH, timestamp: 1000n };
const call = { to: `0x${'12'.repeat(20)}`, data: '0x' };
const unsupported = () => new RpcError('', { code: -32602, unsupportedBlockHash: true });

test('strict call uses canonical EIP-1898 hash reference', async () => {
  const seen = []; const client = { request: async (...args) => { seen.push(args); return '0x'; } };
  assert.equal(await callAtHash(client, call, snapshot), '0x');
  assert.deepEqual(seen, [['eth_call', [call, { blockHash: HASH, requireCanonical: true }]]]);
});

test('strict call refuses numeric fallback when hash pinning is unsupported', async () => {
  let count = 0; const error = unsupported();
  const client = { request: async () => { count++; throw error; } };
  await assert.rejects(callAtHash(client, call, snapshot), e => e === error);
  assert.equal(count, 1);
});

test('numeric fallback checks canonicality on both sides of the read', async () => {
  const seen = []; const client = { request: async (method, params) => {
    seen.push([method, params]);
    if (method === 'eth_call' && typeof params[1] === 'object') throw unsupported();
    return method === 'eth_getBlockByNumber' ? block() : '0x1234';
  } };
  assert.equal(await callAt(client, call, snapshot), '0x1234');
  assert.deepEqual(seen.map(([method]) => method), ['eth_call', 'eth_getBlockByNumber', 'eth_call', 'eth_getBlockByNumber']);
  assert.equal(seen[2][1][1], '0x10');
});

for (const phase of ['before', 'after']) test(`numeric fallback refuses replaced block ${phase} read`, async () => {
  let checks = 0, numericCalls = 0;
  const client = { request: async (method, params) => {
    if (method === 'eth_call' && typeof params[1] === 'object') throw unsupported();
    if (method === 'eth_call') { numericCalls++; return '0x'; }
    checks++;
    return block(phase === 'before' || checks > 1 ? OTHER : HASH);
  } };
  await assert.rejects(callAt(client, call, snapshot), ReorgError);
  assert.equal(numericCalls, phase === 'before' ? 0 : 1);
});

test('unclassified RPC errors and reverts do not trigger numeric fallback', async () => {
  for (const error of [new RpcError('', { code: -32000 }), new RpcError('', { code: 3 }), new Error('unsupported blockHash')]) {
    let count = 0;
    await assert.rejects(callAt({ request: async () => { count++; throw error; } }, call, snapshot), e => e === error);
    assert.equal(count, 1);
  }
});

test('actual transport classifies unsupported EIP-1898 without retaining provider text', async () => {
  const seen = [];
  const client = createClient({ url: 'https://fixture.invalid/secret', maxRps: 100,
    fetch: async (_, init) => {
      const p = JSON.parse(init.body); seen.push(p);
      const payload = p.method === 'eth_call' && typeof p.params[1] === 'object'
        ? { error: { code: -32602, message: 'invalid argument: cannot unmarshal object blockHash secret' } }
        : { result: p.method === 'eth_getBlockByNumber' ? block() : '0x' };
      return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: p.id, ...payload }) };
    } });
  await assert.rejects(callAtHash(client, call, snapshot), e => e.unsupportedBlockHash === true && !JSON.stringify(e).includes('secret'));
  assert.equal(await callAt(client, call, snapshot), '0x');
  assert.equal(seen.length, 5);
});

test('canonicality rejects missing, replaced, and wrong-height headers', async () => {
  for (const observed of [null, block(OTHER), { ...block(), number: '0x11' }]) {
    await assert.rejects(assertCanonical({ request: async () => observed }, snapshot), ReorgError);
  }
  assert.equal(await assertCanonical({ request: async () => block(HASH.toUpperCase().replace('0X', '0x')) }, snapshot), true);
});

test('header quantities remain exact above Number.MAX_SAFE_INTEGER', async () => {
  const quantity = '0x20000000000001';
  const client = { request: async () => ({ ...block(), number: quantity, baseFeePerGas: quantity, timestamp: quantity }) };
  const pinned = await getPinnedBlock(client, quantity);
  assert.equal(pinned.number, 9007199254740993n);
  assert.equal(pinned.timestamp, 9007199254740993n);
  assert.equal(pinned.baseFeePerGas, 9007199254740993n);
  await assertCanonical(client, pinned);
});

test('latest boundary checks freshness and future skew with exact milliseconds', async () => {
  const client = { request: async () => block() };
  assert.equal((await getPinnedBlock(client, 'latest', { now: () => 1_030_000 })).timestamp, 1000n);
  await assert.rejects(getPinnedBlock(client, 'latest', { now: () => 1_030_001 }), StaleError);
  await assert.rejects(getPinnedBlock(client, 'latest', { now: () => 997_999 }), FutureBlockError);
  assert.equal((await getPinnedBlock(client, 'latest', { now: () => 998_000 })).number, 16n);
});

test('historical acquisition does not impose live age but validates exact height', async () => {
  const client = { request: async () => block() };
  assert.equal((await getPinnedBlock(client, '0x10')).number, 16n);
  await assert.rejects(getPinnedBlock(client, '0x11'), RpcError);
});

test('pending and malformed block tags are rejected before upstream calls', async () => {
  let calls = 0; const client = { request: async () => { calls++; return block(); } };
  for (const tag of ['pending', '0x00', '0x-1', 'secret', 16]) await assert.rejects(getPinnedBlock(client, tag), RpcError);
  assert.equal(calls, 0);
});

for (const [field, value] of [
  ['number', '0x01'], ['number', 16], ['timestamp', '-1'], ['timestamp', '0x'],
  ['baseFeePerGas', '0x1z'], ['hash', '0xabc'], ['parentHash', null],
]) test(`rejects malformed header ${field}=${value}`, async () => {
  await assert.rejects(getPinnedBlock({ request: async () => ({ ...block(), [field]: value }) }, '0x10'), RpcError);
});

test('missing base fee remains unknown, zero quantity is accepted', async () => {
  const pinned = await getPinnedBlock({ request: async () => ({ ...block(), baseFeePerGas: null, timestamp: '0x0' }) }, '0x10');
  assert.equal(pinned.baseFeePerGas, null); assert.equal(pinned.timestamp, 0n);
});

test('parseQuantity enforces canonical uint256 without precision loss', () => {
  assert.equal(parseQuantity('0x0'), 0n);
  assert.equal(parseQuantity(`0x${'f'.repeat(64)}`), (1n << 256n) - 1n);
  for (const bad of ['0X1', '0x00', '0x01', '-0x1', '0x1.1', '0x1g', ' 0x1', '0x', '0x1\n', `0x1${'0'.repeat(64)}`, 1, null]) {
    assert.throws(() => parseQuantity(bad), RpcError);
  }
});

test('freshness accepts legacy safe numbers and Date clock; rejects unsafe numbers', () => {
  assert.equal(assertFresh({ timestamp: 100 }, 11, () => new Date(111_000)), true);
  assert.throws(() => assertFresh({ timestamp: 100 }, 11, () => 111_001), StaleError);
  assert.throws(() => assertFresh({ timestamp: 100 }, 11, () => 97_999), FutureBlockError);
  assert.throws(() => assertFresh({ timestamp: Number.MAX_SAFE_INTEGER + 1 }, 11), RpcError);
  assert.throws(() => assertFresh({ timestamp: 100n }, -1), RpcError);
});

test('freshness arithmetic stays exact at uint256 timestamps', () => {
  const timestamp = (1n << 256n) - 1n;
  assert.throws(() => assertFresh({ timestamp }, 30, () => 0), FutureBlockError);
});

test('invalid snapshot identity cannot dispatch a strict read', async () => {
  let calls = 0; const client = { request: async () => { calls++; } };
  for (const pinned of [{ number: -1n, hash: HASH }, { number: 16n, hash: '0x' }, { number: Number.MAX_SAFE_INTEGER + 1, hash: HASH }]) {
    await assert.rejects(callAtHash(client, call, pinned), RpcError);
  }
  assert.equal(calls, 0);
});

test('strict read refuses a provider-reported noncanonical hash without any fallback', async () => {
  let count = 0;
  const client = createClient({ url: 'https://fixture.invalid', fetch: async (_, init) => {
    count++; const p = JSON.parse(init.body);
    return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: p.id,
      error: { code: -32000, message: 'block is not canonical: secret provider details' } }) };
  } });
  await assert.rejects(callAtHash(client, call, snapshot), e => e.kind === 'rpc' && e.code === -32000 && !e.unsupportedBlockHash);
  assert.equal(count, 1);
});
