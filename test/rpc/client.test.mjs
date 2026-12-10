import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createClient, RpcError, redactUrl } from '../../src/rpc/index.mjs';

// LABELLED UNIT FIXTURES: synthetic JSON-RPC peers only; no chain/economic evidence.
const url = 'https://secret-user:secret-password@secret-host.test/secret-path?secret-query=secret-value#secret-fragment';
const response = (value, status = 200, hint = null) => ({ ok: status >= 200 && status < 300, status,
  headers: { get: () => hint }, text: async () => JSON.stringify(value) });
const reply = (p, result = 'ok') => ({ jsonrpc: '2.0', id: p.id, result });
const rpcReply = (p, code, message = 'secret-provider-message') => ({ jsonrpc: '2.0', id: p.id, error: { code, message, data: url } });
const mock = (fn = p => reply(p)) => async (_, init) => {
  const p = JSON.parse(init.body);
  return response(Array.isArray(p) ? p.map(fn) : fn(p));
};
function fixture(options = {}) {
  let time = 0; const waits = [];
  const client = createClient({ url, maxRps: 100, now: () => time,
    sleep: async ms => { waits.push(ms); time += ms; }, random: () => 0,
    fetch: mock(), ...options });
  return { client, waits, time: () => time };
}
const isKind = kind => e => e instanceof RpcError && e.kind === kind;
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('redacts entire URL, including host, query names, malformed and non-URL text', () => {
  for (const input of [url, 'not-a-url secret', undefined]) assert.equal(redactUrl(input), '[redacted RPC URL]');
});

test('single request preserves falsy results and detached API methods', async () => {
  for (const value of [null, false, 0, '']) {
    const { client } = fixture({ fetch: mock(p => reply(p, value)) });
    const { request, stats } = client;
    assert.equal(await request('eth_call'), value);
    assert.equal(stats().requests, 1);
  }
});

test('rate uses milliseconds even at epoch zero, not guessed seconds', async () => {
  const { client, waits, time } = fixture({ maxRps: 2, maxConcurrent: 1 });
  for (let i = 0; i < 5; i++) await client.request('read');
  assert.deepEqual(waits, [500, 500, 500]);
  assert.equal(time(), 1500);
});

test('batch above bucket capacity splits and debits every item without deadlock', async () => {
  const sent = []; let f;
  f = fixture({ maxRps: 2, fetch: async (_, init) => {
    const p = JSON.parse(init.body); sent.push({ time: f.time(), count: p.length });
    return response(p.map(c => reply(c, c.method)).reverse());
  } });
  assert.deepEqual(await f.client.batch(['a', 'b', 'c', 'd', 'e'].map(method => ({ method }))), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(sent, [{ time: 0, count: 2 }, { time: 1000, count: 2 }, { time: 1500, count: 1 }]);
  assert.deepEqual(f.waits, [1000, 500]);
  assert.equal(f.client.stats().requests, 5);
});

test('fractional token refill rounds up exactly at a non-divisor rate', async () => {
  const { client, waits } = fixture({ maxRps: 3 });
  for (let i = 0; i < 7; i++) await client.request('read');
  assert.deepEqual(waits, [334, 333, 333, 334]);
});

test('clock rollback never credits tokens twice', async () => {
  let time = 1000; const waits = [];
  const { client } = fixture({ maxRps: 1, now: () => time, sleep: async ms => { waits.push(ms); time += ms; } });
  await client.request('read'); time = 500;
  await client.request('read');
  assert.deepEqual(waits, [1000, 500]);
});

test('empty/oversized batches fail without dispatch; one-item batch returns array', async () => {
  const { client } = fixture({ maxBatchSize: 2 });
  await assert.rejects(client.batch([]), isKind('input'));
  await assert.rejects(client.batch(Array.from({ length: 3 }, () => ({ method: 'x' }))), isKind('input'));
  assert.equal(client.stats().requests, 0);
  assert.deepEqual(await client.batch([{ method: 'x' }]), ['ok']);
});

test('cap counts items, rejects oversized run atomically before first chunk', async () => {
  const { client } = fixture({ maxRequests: 2, maxRps: 1 });
  await assert.rejects(client.batch([{ method: 'a' }, { method: 'b' }, { method: 'c' }]), isKind('cap'));
  assert.equal(client.stats().requests, 0);
  await client.batch([{ method: 'a' }, { method: 'b' }]);
  await assert.rejects(client.request('c'), isKind('cap'));
  assert.equal(client.stats().requests, 2);
});

test('retry caps count each batch item and fail before a useless backoff', async () => {
  const { client, waits } = fixture({ maxRequests: 4, maxAttempts: 10,
    fetch: mock(p => rpcReply(p, -32005)) });
  await assert.rejects(client.batch([{ method: 'a' }, { method: 'b' }]), isKind('cap'));
  assert.equal(client.stats().requests, 4);
  assert.equal(client.stats().retries, 2);
  assert.equal(waits.length, 1);
});

test('retries are rate limited by item count, not HTTP operation count', async () => {
  let calls = 0;
  const { client, waits, time } = fixture({ maxRps: 2, backoffBaseMs: 10, backoffMaxMs: 10,
    fetch: async (_, init) => {
      const p = JSON.parse(init.body); calls++;
      return response(p.map(c => calls === 1 ? rpcReply(c, -32005) : reply(c)));
    } });
  await client.batch([{ method: 'a' }, { method: 'b' }]);
  assert.deepEqual(waits, [5, 995]); assert.equal(time(), 1000);
  assert.equal(client.stats().requests, 4);
});

for (const [label, hint, expected] of [
  ['absent', null, 50], ['empty', '', 50], ['invalid', 'garbage', 50],
  ['negative', '-1', 50], ['numeric seconds', '0.2', 200],
  ['zero', '0', 50], ['large numeric seconds', '1001', 400],
  ['HTTP date', 'Thu, 01 Jan 1970 00:00:01 GMT', 400],
  ['past HTTP date', 'Wed, 31 Dec 1969 23:59:59 GMT', 50],
  ['fraction ceil', '0.0501', 51], ['invalid numeric date', '2026', 400],
]) test(`Retry-After: ${label}`, async () => {
  let count = 0;
  const { client, waits } = fixture({ backoffBaseMs: 100, backoffMaxMs: 400,
    fetch: async (_, init) => ++count === 1 ? response(null, 429, hint) : response(reply(JSON.parse(init.body))) });
  await client.request('read'); assert.deepEqual(waits, [expected]);
});

test('exponential equal jitter is nonzero and bounded at every retry', async () => {
  const { client, waits } = fixture({ maxAttempts: 6, backoffBaseMs: 100, backoffMaxMs: 250,
    random: () => 0.5, fetch: mock(p => rpcReply(p, -32005)) });
  await assert.rejects(client.request('x'), isKind('rpc'));
  assert.deepEqual(waits, [75, 150, 188, 188, 188]);
  assert.equal(client.stats().requests, 6); assert.equal(client.stats().retries, 5);
});

test('legacy maxRetries=0 means exactly one attempt; maxAttempts=1 also does', async () => {
  for (const options of [{ maxRetries: 0 }, { maxAttempts: 1 }]) {
    const { client } = fixture({ ...options, fetch: mock(p => rpcReply(p, -32016)) });
    await assert.rejects(client.request('x'), isKind('rpc'));
    assert.equal(client.stats().requests, 1);
  }
});

test('validates all work bounds and rejects ambiguous retry options', () => {
  for (const name of ['maxRps', 'maxConcurrent', 'timeoutMs', 'maxAttempts', 'maxRequests', 'maxBatchSize', 'maxPending', 'maxResponseBytes', 'maxRequestBytes']) {
    for (const value of [0, -1, 1.1, Infinity, NaN, Number.MAX_SAFE_INTEGER, '2']) {
      assert.throws(() => fixture({ [name]: value }), TypeError);
    }
  }
  assert.throws(() => fixture({ maxAttempts: 2, maxRetries: 2 }), TypeError);
  assert.throws(() => fixture({ backoffBaseMs: 10, backoffMaxMs: 5 }), TypeError);
  assert.throws(() => fixture({ url: 'secret invalid URL' }), e => !inspect(e).includes('secret invalid'));
});

test('concurrency bound holds until response bodies finish, queue has a cap', async () => {
  const gates = [deferred(), deferred()]; let started = 0;
  const { client } = fixture({ maxConcurrent: 2, maxPending: 3, fetch: async (_, init) => {
    const p = JSON.parse(init.body), index = started++;
    return { ok: true, text: async () => { if (index < 2) await gates[index].promise; return JSON.stringify(reply(p)); } };
  } });
  const a = client.request('a'), b = client.request('b'), c = client.request('c');
  await tick(); assert.equal(started, 2);
  await assert.rejects(client.request('d'), isKind('queue'));
  gates[0].resolve(); await a; await c;
  assert.equal(started, 3); gates[1].resolve(); await b;
});

test('concurrent callers cannot race past the run budget', async () => {
  const { client } = fixture({ maxRequests: 3, maxConcurrent: 10, maxRps: 100 });
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => client.request('x')));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 3);
  assert.equal(client.stats().requests, 3);
});

test('timeout covers response.text even when custom fetch ignores abort', async () => {
  let fire, signal, cleared = false;
  const { client } = fixture({ maxAttempts: 1, timeoutMs: 20,
    setTimer: (callback, ms) => { assert.equal(ms, 20); fire = callback; return 1; },
    clearTimer: id => { assert.equal(id, 1); cleared = true; },
    fetch: async (_, init) => { signal = init.signal; return { ok: true, text: () => new Promise(() => {}) }; } });
  const task = client.request('x'); await tick();
  assert.equal(cleared, false); fire();
  await assert.rejects(task, isKind('timeout'));
  assert.equal(signal.aborted, true); assert.equal(cleared, true);
});

test('timeout covers fetch itself and releases the queue slot', async () => {
  let fire, started = 0;
  const { client } = fixture({ maxAttempts: 1, maxConcurrent: 1,
    setTimer: cb => { fire = cb; return 1; }, clearTimer: () => {},
    fetch: async (_, init) => ++started === 1 ? new Promise(() => {}) : response(reply(JSON.parse(init.body))) });
  const first = client.request('x'), second = client.request('y'); await tick(); fire();
  await assert.rejects(first, isKind('timeout')); assert.equal(await second, 'ok');
});

test('real native streamed response remains under deadline', async () => {
  const { client } = fixture({ maxAttempts: 1, timeoutMs: 10,
    fetch: async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{')); } })) });
  await assert.rejects(client.request('x'), isKind('timeout'));
});

for (const [label, transform] of [
  ['wrong id', p => ({ ...reply(p), id: 'unexpected' })],
  ['wrong ID type', p => ({ ...reply(p), id: Number(p.id) })],
  ['missing id', () => ({ jsonrpc: '2.0', result: 1 })],
  ['wrong version', p => ({ ...reply(p), jsonrpc: '1.0' })],
  ['missing result', p => ({ jsonrpc: '2.0', id: p.id })],
  ['both result and error', p => ({ ...reply(p), error: { code: -1, message: 'secret' } })],
  ['malformed error', p => ({ jsonrpc: '2.0', id: p.id, error: { code: 'secret' } })],
  ['null response', () => null], ['array for single', p => [reply(p)]],
]) test(`rejects malformed single reply: ${label}`, async () => {
  const { client } = fixture({ fetch: mock(transform) });
  await assert.rejects(client.request('x'), isKind('protocol'));
  assert.equal(client.stats().requests, 1);
});

for (const [label, transform] of [
  ['missing', p => [reply(p[0])]], ['duplicate', p => [reply(p[0]), reply(p[0])]],
  ['unexpected', p => [reply(p[0]), reply({ id: 'unexpected' })]],
  ['extra', p => [...p.map(c => reply(c)), reply({ id: 'extra' })]],
  ['object for batch', p => reply(p[0])],
]) test(`rejects malformed batch: ${label}`, async () => {
  const { client } = fixture({ fetch: async (_, init) => response(transform(JSON.parse(init.body))) });
  await assert.rejects(client.batch([{ method: 'a' }, { method: 'b' }]), isKind('protocol'));
});

test('invalid JSON fails as protocol error without parser text or cause', async () => {
  const { client } = fixture({ fetch: async () => ({ ok: true, text: async () => 'secret bad json' }) });
  await assert.rejects(client.request('x'), e => isKind('protocol')(e) && !inspect(e).includes('secret'));
});

test('batch validates all IDs before surfacing provider errors', async () => {
  const { client } = fixture({ fetch: async (_, init) => {
    const p = JSON.parse(init.body); return response([rpcReply(p[0], -32005), reply({ id: 'unknown' })]);
  } });
  await assert.rejects(client.batch([{ method: 'a' }, { method: 'b' }]), isKind('protocol'));
  assert.equal(client.stats().retries, 0);
});

test('permanent batch errors prevent retry of a mixed response', async () => {
  const { client } = fixture({ fetch: async (_, init) => {
    const p = JSON.parse(init.body); return response([rpcReply(p[0], -32005), rpcReply(p[1], 3)]);
  } });
  await assert.rejects(client.batch([{ method: 'a' }, { method: 'b' }]), e => e.code === 3);
  assert.equal(client.stats().retries, 0);
});

test('provider/network/parser messages and causes cannot escape even after retries', async () => {
  for (const fetch of [mock(p => rpcReply(p, -32005, url)),
    async () => { throw new Error(url, { cause: new Error('secret nested') }); },
    async () => response(url, 503),
    mock(p => rpcReply(p, 3, 'secret revert'))]) {
    const { client } = fixture({ fetch, maxAttempts: 2 });
    await assert.rejects(client.request('eth_call'), e => {
      for (const rendered of [String(e), inspect(e), JSON.stringify(e), JSON.stringify(client.stats())]) assert.ok(!rendered.includes('secret'), rendered);
      assert.equal(e.cause, undefined); assert.equal(e.rpcError, undefined); return true;
    });
  }
});

test('HTTP errors never read provider bodies and nonretryable status fails once', async () => {
  const { client } = fixture({ fetch: async () => ({ ok: false, status: 401, text: () => { throw new Error('must not read'); } }) });
  await assert.rejects(client.request('x'), e => e.status === 401 && e.kind === 'http');
  assert.equal(client.stats().requests, 1);
});

test('request and response sizes are bounded', async () => {
  const a = fixture({ maxRequestBytes: 100 });
  await assert.rejects(a.client.request('x', ['x'.repeat(200)]), isKind('size'));
  assert.equal(a.client.stats().requests, 0);
  for (const fetch of [mock(p => reply(p, 'x'.repeat(500))), async () => new Response('x'.repeat(500))]) {
    const { client } = fixture({ maxResponseBytes: 100, fetch });
    await assert.rejects(client.request('x'), isKind('size'));
    assert.equal(client.stats().requests, 1);
  }
});

test('serialization errors are sanitized and method counters resist prototype keys', async () => {
  const { client } = fixture(); const cyclic = []; cyclic.push(cyclic);
  await assert.rejects(client.request('x', cyclic), isKind('input'));
  await assert.rejects(client.request(url), isKind('input'));
  await client.request('constructor'); await client.request('toString');
  assert.equal(client.stats().byMethod.constructor, 1);
  const stats = client.stats(); stats.byMethod.constructor = 99;
  assert.equal(client.stats().byMethod.constructor, 1);
});

test('request params are snapshotted before a queued dispatch', async () => {
  const gate = deferred(); const seen = []; let n = 0;
  const { client } = fixture({ maxConcurrent: 1, fetch: async (_, init) => {
    const p = JSON.parse(init.body); seen.push(p.params); if (++n === 1) await gate.promise;
    return response(reply(p));
  } });
  const first = client.request('a'), params = [{ value: 1 }], second = client.request('b', params);
  params[0].value = 2; gate.resolve(); await Promise.all([first, second]);
  assert.deepEqual(seen[1], [{ value: 1 }]);
});

test('stream timeout cancels the body reader, not just the fetch signal', async () => {
  let cancelled = false;
  const { client } = fixture({ maxAttempts: 1, timeoutMs: 10,
    fetch: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } })) });
  await assert.rejects(client.request('x'), isKind('timeout'));
  assert.equal(cancelled, true);
});

test('invalid UTF-8 is a nonretryable sanitized protocol failure', async () => {
  const { client } = fixture({ fetch: async () => new Response(new Uint8Array([0xff, 0xfe])) });
  await assert.rejects(client.request('x'), isKind('protocol'));
  assert.equal(client.stats().requests, 1);
});

test('late fetch completion after timeout cannot begin a body read or change stats', async () => {
  const gate = deferred(); let fire, read = false, cancelled = false;
  const { client } = fixture({ maxAttempts: 1, setTimer: cb => { fire = cb; }, clearTimer: () => {},
    fetch: () => gate.promise });
  const pending = client.request('x'); await tick(); fire();
  await assert.rejects(pending, isKind('timeout'));
  const before = client.stats();
  gate.resolve({ ok: true, body: { cancel: async () => { cancelled = true; } }, text: async () => { read = true; } });
  await tick(); assert.equal(read, false); assert.equal(cancelled, true);
  assert.deepEqual(client.stats(), before);
});

test('oversized Retry-After is ignored rather than parsed into an unbounded bigint', async () => {
  let n = 0;
  const { client, waits } = fixture({ backoffBaseMs: 100, fetch: async (_, init) =>
    ++n === 1 ? response(null, 429, '9'.repeat(1000)) : response(reply(JSON.parse(init.body))) });
  await client.request('x'); assert.deepEqual(waits, [50]);
});
