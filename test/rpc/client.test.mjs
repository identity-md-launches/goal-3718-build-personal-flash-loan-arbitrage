import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, RpcError, redactUrl } from '../../src/rpc/index.mjs';

// Every fetch below is an explicitly labeled unit-test mock; no chain is contacted.
const response = (value, ok = true, status = 200, headers = {}) => ({ ok, status, headers: { get: k => headers[k.toLowerCase()] ?? null }, text: async () => JSON.stringify(value) });
const rpcMock = (result) => async (_url, init) => { const p = JSON.parse(init.body); return response({ jsonrpc: '2.0', id: p.id, result }); };

test('redacts URL path, query and userinfo', () => {
  const r = redactUrl('https://user:secret@example.test/v1/key-abc?apiKey=top&x=y#frag');
  assert.equal(r, 'https://redacted:redacted@example.test/redacted?apiKey=redacted&x=redacted');
});

test('rate limiter spaces requests at maxRps', async () => {
  let clock = 0; const sleeps = [];
  const client = createClient({ url: 'https://rpc.test/key', maxRps: 2, maxConcurrent: 1, now: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms; }, fetch: rpcMock('ok') });
  await Promise.all([client.request('a'), client.request('b'), client.request('c')]);
  assert.ok(sleeps.some(x => x >= 490));
  assert.equal(client.stats().requests, 3);
});

test('retries 429 with Retry-After and bounded exponential delays', async () => {
  let n = 0; const delays = [];
  const fetch = async () => ++n < 3 ? response({ error: { code: -32005, message: 'rate limit' } }, true, 200, { 'retry-after': '0.2' }) : response({ result: 7 });
  const client = createClient({ url: 'https://rpc.test', maxRps: 100, maxRetries: 3, backoffBaseMs: 10, backoffMaxMs: 100, sleep: async ms => delays.push(ms), fetch });
  assert.equal(await client.request('x'), 7); assert.equal(client.stats().retries, 2); assert.deepEqual(delays, [100, 100]);
});

test('request cap applies to batch calls', async () => {
  const client = createClient({ url: 'https://rpc.test', maxRequests: 2, fetch: rpcMock(1) });
  await client.batch([{ method: 'a' }, { method: 'b' }]);
  await assert.rejects(() => client.request('c'), e => e instanceof RpcError && e.kind === 'cap');
});

test('errors and stats never expose endpoint credentials', async () => {
  const url = 'https://u:password@rpc.test/path/secret?key=private';
  const fetch = async () => { throw new Error('socket failed'); };
  const client = createClient({ url, maxRetries: 0, fetch });
  await assert.rejects(() => client.request('x'), e => !e.message.includes('password') && !e.message.includes('private') && !e.message.includes(url));
  assert.ok(!JSON.stringify(client.stats()).includes('private'));
});
