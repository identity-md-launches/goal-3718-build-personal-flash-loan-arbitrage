import test from 'node:test';
import assert from 'node:assert/strict';
import { callAt, assertCanonical, assertFresh, ReorgError, StaleError } from '../../src/rpc/index.mjs';

const block = (hash = '0xabc') => ({ number: '0x10', hash, parentHash: '0xdef', timestamp: '0x3e8', baseFeePerGas: '0x2' });
test('callAt falls back from refused EIP-1898 and rechecks hash', async () => {
  const seen = []; const client = { request: async (method, params) => { seen.push(params); if (method === 'eth_call' && typeof params[1] === 'object') throw new Error('unsupported blockHash'); if (method === 'eth_getBlockByNumber') return block(); return '0xresult'; } };
  assert.equal(await callAt(client, { to: '0x1', data: '0x' }, { number: 16, hash: '0xabc' }), '0xresult');
  assert.equal(typeof seen[1][1], 'string'); assert.equal(seen.length, 3);
});

test('assertCanonical rejects a changed hash', async () => {
  const client = { request: async () => block('0xchanged') };
  await assert.rejects(() => assertCanonical(client, { number: 16, hash: '0xabc' }), ReorgError);
});

test('assertFresh rejects old evidence using injected clock', () => {
  assert.throws(() => assertFresh({ number: 1, timestamp: 100 }, 10, () => 111_000), StaleError);
  assert.equal(assertFresh({ number: 1, timestamp: 100 }, 11, () => 111_000), true);
});
