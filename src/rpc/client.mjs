/** Small, dependency-free JSON-RPC client with bounded work. */

const sleepReal = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const asMs = (now) => { const n = Number(now()); return n < 1e12 ? n * 1000 : n; };

/** Redact credentials, path keys, query values, and fragments from an RPC URL. */
export function redactUrl(input) {
  const raw = String(input ?? '');
  try {
    const u = new URL(raw);
    u.username = u.password = 'redacted';
    if (u.pathname && u.pathname !== '/') u.pathname = '/redacted';
    for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, 'redacted');
    u.hash = '';
    return u.toString();
  } catch {
    return raw.replace(/(https?:\/\/)([^/@\s]+@)/ig, '$1redacted@')
      .replace(/([/?&](?:key|token|apikey|api_key|secret|auth)[=:/])[^&\s/]*/ig, '$1redacted')
      .replace(/([?&])[^=\s]+=[^&\s]*/g, '$1redacted=redacted');
  }
}

/** Error raised when a request or its retry budget is exhausted. */
export class RpcError extends Error {
  constructor(message, { cause, method, kind = 'rpc', status, code } = {}) {
    super(message, { cause }); this.name = 'RpcError'; this.method = method; this.kind = kind; this.status = status; this.code = code;
  }
}
/** Error raised when the observed block changed during a pinned operation. */
export class ReorgError extends Error { constructor(message) { super(message); this.name = 'ReorgError'; } }
/** Error raised when pinned evidence is older than the configured limit. */
export class StaleError extends Error { constructor(message) { super(message); this.name = 'StaleError'; } }

const retryableRpc = (e) => e && (e.code === -32005 || e.code === -32016 || /rate.?limit|too many requests/i.test(e.message ?? ''));

/** Create a bounded JSON-RPC client. All options are owner-controlled per run. */
export function createClient({ url, maxRps = 5, maxConcurrent = 2, timeoutMs = 15_000, maxRetries = 3,
  backoffBaseMs = 250, backoffMaxMs = 10_000, maxRequests = 1000, fetch: fetchImpl = globalThis.fetch,
  now = () => Date.now(), sleep = sleepReal } = {}) {
  if (!url || typeof fetchImpl !== 'function') throw new TypeError('url and fetch are required');
  const safeUrl = redactUrl(url), stats = { requests: 0, retries: 0, failures: 0, bytes: 0, byMethod: {} };
  const clean = (message) => String(message).replaceAll(String(url), safeUrl);
  let active = 0, tokens = Math.max(1, maxRps), last = asMs(now);
  const waiters = [];
  const acquire = async (cost = 1) => {
    while (true) {
      const t = asMs(now), elapsed = Math.max(0, t - last); last = t;
      tokens = Math.min(Math.max(1, maxRps), tokens + elapsed * maxRps / 1000);
      if (tokens >= cost) { tokens -= cost; return; }
      await sleep(Math.max(1, Math.ceil((cost - tokens) * 1000 / maxRps)));
    }
  };
  const slot = async () => { while (active >= Math.max(1, maxConcurrent)) await new Promise(r => waiters.push(r)); active++; };
  const release = () => { active--; waiters.shift()?.(); };
  const consume = (methods) => {
    if (stats.requests + methods.length > maxRequests) throw new RpcError('RPC request cap exceeded', { kind: 'cap', method: methods[0] });
    stats.requests += methods.length; for (const m of methods) stats.byMethod[m] = (stats.byMethod[m] ?? 0) + 1;
  };
  const retryDelay = (attempt, retryAfter) => {
    const hinted = Number(retryAfter); const base = Number.isFinite(hinted) ? (hinted > 1000 ? hinted : hinted * 1000) : backoffBaseMs * 2 ** attempt;
    return Math.min(backoffMaxMs, Math.max(0, base));
  };
  const execute = async (calls) => {
    const methods = calls.map(c => c.method); await slot();
    let attempt = 0;
    try { while (true) {
      consume(methods);
      await acquire();
      const payload = calls.length === 1 ? { jsonrpc: '2.0', id: calls[0].id, method: calls[0].method, params: calls[0].params } : calls.map(c => ({ jsonrpc: '2.0', id: c.id, method: c.method, params: c.params }));
      const body = JSON.stringify(payload); let response, raw;
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try { response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: controller?.signal }); }
        finally { if (timer) clearTimeout(timer); }
        raw = await response.text(); stats.bytes += new TextEncoder().encode(raw).byteLength + new TextEncoder().encode(body).byteLength;
        if (!response.ok) throw new RpcError(`HTTP ${response.status} from ${safeUrl}`, { kind: 'http', status: response.status });
        let parsed; try { parsed = JSON.parse(raw); } catch (cause) { throw new RpcError(`Invalid JSON-RPC response from ${safeUrl}`, { cause, kind: 'protocol' }); }
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const bad = list.find(x => x?.error); if (bad) { const e = new RpcError(bad.error.message ?? 'JSON-RPC error', { method: bad.method ?? methods[0], code: bad.error.code, kind: 'rpc' }); e.rpcError = bad.error; throw e; }
        return calls.length === 1 ? list[0]?.result : calls.map(c => list.find(x => x?.id === c.id)?.result);
      } catch (cause) {
        const message = clean(cause?.message ?? cause);
        const retryable = cause instanceof RpcError && (cause.status === 429 || cause.status >= 500 || retryableRpc(cause)) || !(cause instanceof RpcError);
        if (!retryable || attempt >= maxRetries) { stats.failures++; if (cause instanceof RpcError) throw cause; throw new RpcError(`RPC network failure at ${safeUrl}: ${message}`, { cause, method: methods[0], kind: /abort|timeout/i.test(message) ? 'timeout' : 'network' }); }
        stats.retries++; await sleep(retryDelay(attempt++, response?.headers?.get?.('retry-after')));
      }
    } } finally { release(); }
  };
  const nextId = (() => { let n = 0; return () => ++n; })();
  /** Request one JSON-RPC method. @param {string} method @param {unknown[]} params @returns {Promise<unknown>} */
  const request = (method, params = []) => execute([{ id: nextId(), method, params }]);
  /** Request a JSON-RPC batch in one bounded HTTP operation. @param {Array<{method:string,params?:unknown[]}>} calls @returns {Promise<unknown[]>} */
  const batch = (calls) => execute(calls.map(c => ({ ...c, params: c.params ?? [], id: nextId() })));
  /** Return a copy of operating counters, with no endpoint credentials. */
  const getStats = () => ({ ...stats, byMethod: { ...stats.byMethod }, url: safeUrl });
  return { request, batch, stats: getStats };
}
