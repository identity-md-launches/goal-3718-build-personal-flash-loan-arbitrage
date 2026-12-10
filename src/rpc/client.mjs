/** Dependency-free, bounded JSON-RPC transport. Clocks and delays use milliseconds. */
const sleepReal = ms => new Promise(resolve => setTimeout(resolve, ms));
const own = (object, key) => Object.hasOwn(object, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = (value, min, max, name) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new TypeError(`Invalid RPC option: ${name}`);
  return value;
};
const clockMs = now => {
  const value = Number(now());
  if (!Number.isSafeInteger(value) || value < 0) throw new RpcError('Invalid RPC clock', { kind: 'config' });
  return value;
};

/** Redact the entire endpoint, including secret-bearing hostnames and query names. */
export function redactUrl() { return '[redacted RPC URL]'; }

const messages = {
  rpc: 'RPC provider rejected the request', http: 'RPC HTTP request failed',
  protocol: 'Invalid JSON-RPC response', network: 'RPC network failure',
  timeout: 'RPC attempt timed out', cap: 'RPC request cap exceeded',
  queue: 'RPC pending operation cap exceeded', input: 'Invalid RPC request',
  config: 'Invalid RPC configuration', size: 'RPC payload size limit exceeded',
};
/** Diagnostics intentionally retain no provider text, data, URL, or cause. */
export class RpcError extends Error {
  constructor(_message, { kind = 'rpc', status, code, unsupportedBlockHash = false } = {}) {
    const safeKind = own(messages, kind) ? kind : 'rpc';
    super(messages[safeKind]);
    this.name = 'RpcError'; this.kind = safeKind;
    if (Number.isSafeInteger(status) && status >= 100 && status <= 599) this.status = status;
    if (Number.isSafeInteger(code) && code >= -2147483648 && code <= 2147483647) this.code = code;
    if (unsupportedBlockHash === true) this.unsupportedBlockHash = true;
  }
}
export class ReorgError extends Error {
  constructor() { super('Pinned block is no longer canonical'); this.name = 'ReorgError'; this.kind = 'reorg'; }
}
export class StaleError extends Error {
  constructor() { super('Pinned block is stale'); this.name = 'StaleError'; this.kind = 'stale'; }
}
export class FutureBlockError extends Error {
  constructor() { super('Pinned block timestamp is implausibly in the future'); this.name = 'FutureBlockError'; this.kind = 'future'; }
}

// Do not convert absent/blank headers to zero. Numeric values are seconds, always.
function retryHint(value, now, ceiling) {
  if (typeof value !== 'string' || value.length > 256 || !value.trim()) return null;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const [seconds, fraction = ''] = text.split('.');
    let ms = BigInt(seconds) * 1000n + BigInt((fraction + '000').slice(0, 3));
    if (/[1-9]/.test(fraction.slice(3))) ms++;
    return Number(ms > BigInt(ceiling) ? BigInt(ceiling) : ms);
  }
  // Only an HTTP date, not Date.parse's permissive numeric/date shorthand.
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? Math.min(ceiling, Math.max(0, parsed - clockMs(now))) : null;
}

/**
 * Legacy option names remain supported. maxAttempts includes the first attempt;
 * maxRetries excludes it (specifying both is an error). A batch is limited to
 * maxBatchSize items, then dispatched in chunks no larger than bucket capacity.
 * Each dispatched item, including retries, consumes rate and run budgets.
 */
export function createClient(options = {}) {
  const { url, maxRps = 5, maxConcurrent = 2, timeoutMs = 15_000,
    backoffBaseMs = 250, backoffMaxMs = 10_000, maxRequests = 1000,
    maxBatchSize = 100, maxPending = 1000, maxResponseBytes = 8_388_608,
    maxRequestBytes = 1_048_576, fetch: fetchImpl = globalThis.fetch,
    now = () => Date.now(), sleep = sleepReal, random = Math.random,
    setTimer = setTimeout, clearTimer = clearTimeout } = options;
  if (options.maxAttempts !== undefined && options.maxRetries !== undefined) throw new TypeError('Use maxAttempts or maxRetries');
  const maxAttempts = options.maxAttempts ?? (integer(options.maxRetries ?? 3, 0, 19, 'maxRetries') + 1);
  for (const [name, value, max] of [
    ['maxRps', maxRps, 1_000_000], ['maxConcurrent', maxConcurrent, 1024],
    ['timeoutMs', timeoutMs, 300_000], ['maxAttempts', maxAttempts, 20],
    ['backoffBaseMs', backoffBaseMs, 300_000], ['backoffMaxMs', backoffMaxMs, 300_000],
    ['maxRequests', maxRequests, 1_000_000], ['maxBatchSize', maxBatchSize, 1000],
    ['maxPending', maxPending, 10_000], ['maxResponseBytes', maxResponseBytes, 67_108_864],
    ['maxRequestBytes', maxRequestBytes, 67_108_864],
  ]) integer(value, 1, max, name);
  if (backoffBaseMs > backoffMaxMs) throw new TypeError('Invalid RPC backoff range');
  try {
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error();
  } catch { throw new TypeError('Invalid RPC URL'); }
  for (const fn of [fetchImpl, now, sleep, random, setTimer, clearTimer]) if (typeof fn !== 'function') throw new TypeError('Invalid RPC dependency');

  const stats = { requests: 0, retries: 0, failures: 0, bytes: 0, byMethod: Object.create(null) };
  const capacity = BigInt(maxRps) * 1000n;
  let credit = capacity, last = BigInt(clockMs(now)), active = 0, pending = 0, nextId = 0n;
  const waiters = [];
  const slot = async () => {
    if (active < maxConcurrent) { active++; return; }
    await new Promise(resolve => waiters.push(resolve)); // release transfers its slot
  };
  const release = () => { const waiter = waiters.shift(); if (waiter) waiter(); else active--; };
  const acquire = async count => {
    const cost = BigInt(count) * 1000n;
    while (true) {
      const current = BigInt(clockMs(now));
      if (current > last) {
        credit += (current - last) * BigInt(maxRps);
        if (credit > capacity) credit = capacity;
        last = current;
      }
      if (credit >= cost) { credit -= cost; return; }
      await sleep(Number((cost - credit + BigInt(maxRps) - 1n) / BigInt(maxRps)));
    }
  };
  const cap = count => {
    if (count > maxRequests - stats.requests) throw new RpcError('', { kind: 'cap' });
  };
  const encoder = new TextEncoder();
  const validate = (parsed, calls, isBatch) => {
    if (isBatch ? !Array.isArray(parsed) : !object(parsed)) throw new RpcError('', { kind: 'protocol' });
    const list = isBatch ? parsed : [parsed];
    if (list.length !== calls.length) throw new RpcError('', { kind: 'protocol' });
    const expected = new Set(calls.map(c => c.id)), replies = new Map();
    for (const item of list) {
      if (!object(item) || item.jsonrpc !== '2.0' || !expected.has(item.id) || replies.has(item.id) ||
          own(item, 'result') === own(item, 'error')) throw new RpcError('', { kind: 'protocol' });
      if (own(item, 'error') && (!object(item.error) || !Number.isSafeInteger(item.error.code) ||
          item.error.code < -2147483648 || item.error.code > 2147483647 || typeof item.error.message !== 'string')) {
        throw new RpcError('', { kind: 'protocol' });
      }
      replies.set(item.id, item);
    }
    const errors = calls.map(c => replies.get(c.id)).filter(r => own(r, 'error')).map(r => r.error);
    if (errors.length) {
      // A permanent batch error must not be hidden by another item's retryable error.
      const error = errors.find(e => ![-32005, -32016].includes(e.code)) ?? errors[0];
      const unsupportedBlockHash = [-32602, -32000, -32001, -32004].includes(error.code) &&
        /(?:unsupported|not supported|invalid argument|cannot unmarshal)/i.test(error.message) &&
        /(?:blockhash|block hash|eip.?1898|object)/i.test(error.message);
      throw new RpcError('', { code: error.code, unsupportedBlockHash });
    }
    return calls.map(c => replies.get(c.id).result);
  };
  const attempt = async (body, calls, isBatch) => {
    const controller = new AbortController();
    let timer, cancelBody = () => {};
    const work = (async () => {
      const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body, signal: controller.signal, redirect: 'error' });
      // A late custom fetch response must not start an unbounded body read.
      if (controller.signal.aborted) {
        try { void response.body?.cancel()?.catch(() => {}); } catch { /* discard */ }
        throw new RpcError('', { kind: 'timeout' });
      }
      let hint = null;
      try { hint = retryHint(response.headers?.get?.('retry-after'), now, backoffMaxMs); } catch { /* ignore malformed hints */ }
      if (!response.ok) {
        // Do not consume untrusted HTTP error bodies, even for diagnostics.
        try { await response.body?.cancel(); } catch { /* diagnostic intentionally omitted */ }
        return { error: new RpcError('', { kind: 'http', status: response.status }), hint };
      }
      let raw;
      if (response.body?.getReader) {
        const reader = response.body.getReader(), chunks = []; let size = 0;
        cancelBody = () => { void reader.cancel().catch(() => {}); };
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maxResponseBytes) { void reader.cancel().catch(() => {}); throw new RpcError('', { kind: 'size' }); }
            chunks.push(value);
          }
          const bytes = new Uint8Array(size); let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
          try { raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
          catch { throw new RpcError('', { kind: 'protocol' }); }
        } finally { cancelBody = () => {}; reader.releaseLock(); }
      } else {
        // Test/custom fetch compatibility; native fetch uses the bounded stream above.
        raw = await response.text();
      }
      if (controller.signal.aborted) throw new RpcError('', { kind: 'timeout' });
      if (typeof raw !== 'string') throw new RpcError('', { kind: 'protocol' });
      const length = encoder.encode(raw).byteLength;
      if (length > maxResponseBytes) throw new RpcError('', { kind: 'size' });
      stats.bytes += length;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { throw new RpcError('', { kind: 'protocol' }); }
      try { return { values: validate(parsed, calls, isBatch), hint }; }
      catch (error) { return { error, hint }; }
    })();
    try {
      return await Promise.race([work, new Promise((_, reject) => {
        timer = setTimer(() => {
          controller.abort();
          try { cancelBody(); } catch { /* timeout diagnostics stay fixed */ }
          reject(new RpcError('', { kind: 'timeout' }));
        }, timeoutMs);
      })]);
    } catch (error) {
      return { error: error instanceof RpcError ? error : new RpcError('', { kind: 'network' }), hint: null };
    } finally { clearTimer(timer); }
  };
  const dispatch = async (calls, isBatch) => {
    const body = JSON.stringify(isBatch ? calls : calls[0]);
    const bodyBytes = encoder.encode(body).byteLength;
    if (bodyBytes > maxRequestBytes) throw new RpcError('', { kind: 'size' });
    for (let index = 0; index < maxAttempts; index++) {
      cap(calls.length);
      await acquire(calls.length);
      cap(calls.length); // another operation may have dispatched while we waited
      stats.requests += calls.length;
      if (index > 0) stats.retries += calls.length;
      stats.bytes += bodyBytes;
      for (const c of calls) stats.byMethod[c.method] = (stats.byMethod[c.method] ?? 0) + 1;
      const { values, error, hint } = await attempt(body, calls, isBatch);
      if (!error) return values;
      const retryable = ['network', 'timeout'].includes(error.kind) ||
        error.kind === 'http' && (error.status === 429 || error.status >= 500) ||
        error.kind === 'rpc' && [-32005, -32016].includes(error.code);
      if (!retryable || index + 1 === maxAttempts) throw error;
      cap(calls.length); // do not delay when the run budget is exhausted
      const base = Math.min(backoffMaxMs, backoffBaseMs * 2 ** index);
      const sample = random();
      if (!Number.isFinite(sample) || sample < 0 || sample >= 1) throw new RpcError('', { kind: 'config' });
      // Equal jitter avoids zero-delay retries; hints are a bounded minimum.
      const jitter = Math.ceil(base / 2 + sample * base / 2);
      await sleep(Math.min(backoffMaxMs, Math.max(jitter, hint ?? 0)));
    }
  };
  const execute = async (input, isBatch) => {
    if (!Array.isArray(input) || input.length === 0 || input.length > maxBatchSize) throw new RpcError('', { kind: 'input' });
    let calls;
    try {
      calls = input.map(c => {
        if (!object(c) || typeof c.method !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(c.method) || !Array.isArray(c.params ?? [])) throw new Error();
        return { jsonrpc: '2.0', id: (++nextId).toString(), method: c.method, params: c.params ?? [] };
      });
      // Snapshot mutable arguments before queuing; discard serialization exceptions.
      const serialized = JSON.stringify(calls);
      if (encoder.encode(serialized).byteLength > maxRequestBytes) throw new RpcError('', { kind: 'size' });
      calls = JSON.parse(serialized);
    } catch (error) { throw error instanceof RpcError ? error : new RpcError('', { kind: 'input' }); }
    if (pending >= maxPending) throw new RpcError('', { kind: 'queue' });
    pending++;
    await slot();
    try {
      cap(calls.length);
      const results = [];
      for (let i = 0; i < calls.length; i += maxRps) results.push(...await dispatch(calls.slice(i, i + maxRps), isBatch));
      return isBatch ? results : results[0];
    } catch (error) {
      stats.failures++;
      throw error instanceof RpcError ? error : new RpcError('', { kind: 'network' });
    } finally { pending--; release(); }
  };
  return {
    request: (method, params = []) => execute([{ method, params }], false),
    batch: calls => execute(calls, true),
    stats: () => ({ ...stats, byMethod: { ...stats.byMethod }, url: redactUrl(url) }),
  };
}
