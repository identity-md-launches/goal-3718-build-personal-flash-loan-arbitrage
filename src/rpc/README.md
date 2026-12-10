# Bounded RPC transport

This module uses Node built-ins. It does not select deployments, sign transactions,
validate the chain ID, or supply economic evidence. The owner-facing scanner must
verify `parseQuantity(await client.request('eth_chainId')) === 8453n` before reads.
Public callers must restrict their requested methods to reads.

## Compatible API and settings mapping

`createClient` returns `{request(method, params = []), batch(calls), stats()}`.
Methods can be detached. `request` returns the result value; `batch` returns an
array in input order, including for one item. Any item failure rejects the batch;
partial successes are not returned. A retried chunk repeats all its items, so use
this transport for idempotent reads. IDs are opaque decimal strings, unique within
a client. A transport batch is not an atomic snapshot: pin each item explicitly.

```js
import {
  createClient, getPinnedBlock, callAtHash, assertCanonical, assertFresh,
} from './index.mjs';

// settings is supplied by the adjacent settings/CLI module.
const client = createClient({
  url: settings.rpcUrl,
  maxRps: settings.requestsPerSecond,
  maxConcurrent: settings.maxConcurrentRequests,
  timeoutMs: settings.requestTimeoutMs,
  maxAttempts: settings.maxAttempts,
  backoffBaseMs: settings.retryBaseDelayMs,
  backoffMaxMs: settings.retryMaxDelayMs,
  maxRequests: settings.maxRequestsPerRun,
});
const snapshot = await getPinnedBlock(client, 'latest', {
  maxAgeSeconds: settings.maxSnapshotAgeSeconds,
});
const result = await callAtHash(client, call, snapshot);
await assertCanonical(client, snapshot);
assertFresh(snapshot, settings.maxSnapshotAgeSeconds); // before publishing
```

Existing option names remain valid. `maxRetries` excludes the first attempt and
has legacy default 3. Prefer explicit `maxAttempts` (the example config uses 3);
passing both is rejected. Unknown settings are not automatically mapped.

| Option | Default | Accepted range |
| --- | ---: | ---: |
| maxRps | 5 | 1–1,000,000 |
| maxConcurrent | 2 | 1–1,024 |
| timeoutMs | 15,000 | 1–300,000 |
| maxAttempts | 4 (legacy default) | 1–20 |
| maxRetries | 3 | 0–19 |
| backoffBaseMs | 250 | 1–300,000 |
| backoffMaxMs | 10,000 | base–300,000 |
| maxRequests | 1,000 | 1–1,000,000 |
| maxBatchSize | 100 | 1–1,000 |
| maxPending | 1,000 | 1–10,000 |
| maxRequestBytes | 1,048,576 | 1–67,108,864 |
| maxResponseBytes | 8,388,608 | 1–67,108,864 |

All options in the table are safe integer numbers. A batch over `maxBatchSize`
is rejected. A permitted batch exceeding `maxRps` is split into sequential HTTP
batches of at most `maxRps` items. Each dispatch debits its full item count from
the token bucket and the run budget, including retries. The bucket starts full,
allows a burst of `maxRps`, refills at `maxRps` per second, and uses exact bigint
millisecond credits. It never waits for a cost above its capacity. This is a token
bucket, not a rolling one-second-window limit.

`maxPending` includes active and queued logical operations. Concurrency slots
remain occupied during rate waits, retries and body reads. New work over the queue
cap fails immediately. Request-cap checks are repeated after rate waits to prevent
concurrent dispatch races. Limits apply per client; use one shared client per run.

The deadline covers fetch and the complete body read. Native response streams are
size limited while reading and cancelled on timeout; redirects are rejected.
Custom fetch implementations may provide `text()` instead: that fallback checks
size after buffering but still has a deadline. Custom fetch/sleep/timer functions
are trusted dependencies and must honor cancellation and advance clocks correctly;
a JavaScript deadline cannot interrupt a synchronously blocked event loop or force
an arbitrary injected fetch to stop its underlying work.

Equal jitter selects a nonzero delay between half and all of the capped exponential
backoff. `Retry-After` accepts decimal seconds (including fractional seconds) or
IMF-fixdate HTTP dates. Missing, blank, negative, malformed or overlong hints are
ignored. Hints are a minimum, clipped at `backoffMaxMs`; a zero/past hint cannot
remove the jittered backoff. Retryable outcomes are network errors, timeouts,
HTTP 429/5xx, and RPC codes -32005/-32016. Permanent/malformed errors fail once.

Injection hooks: `fetch`, `now` (epoch milliseconds; no seconds heuristic), `sleep`
(milliseconds), `random` ([0,1)), `setTimer`, `clearTimer`. Unit tests use synthetic
peers and clocks, never altered chain state or economic mock output.

`stats()` returns a copy: `requests` is outbound items, `retries` is outbound
retry items, `failures` is failed admitted logical operations, `bytes` is serialized
request bytes plus fully read accepted-size response bytes, and `byMethod` counts
outbound items. It is not a wire-byte or billing measurement: HTTP overhead,
HTTP error bodies, partial/timed-out bodies and oversized bodies are excluded.
`url` is always `[redacted RPC URL]`. Invalid inputs and queue rejection are not
admitted-operation failures. Count/byte bounds keep number counters exact; block
quantities and rate-credit arithmetic use bigint.

## Block APIs and errors

Existing exports: `createClient`, `redactUrl`, `RpcError`, `ReorgError`, `StaleError`,
`getPinnedBlock`, `callAt`, `assertCanonical`, `assertFresh`.
New exports: `callAtHash`, `parseQuantity`, `FutureBlockError`.

`getPinnedBlock(client, tag = 'latest', options = {})` returns number, timestamp,
and non-null baseFeePerGas as bigint (the architecture contract), plus normalized
hash and parentHash. Missing baseFeePerGas stays null. It validates canonical
uint256 JSON-RPC quantities and complete hashes. Pending/Flashblocks tags are
rejected. Latest checks age (default 30s) and future tolerance (default 2s).
Explicit historical numbers and safe/finalized/earliest tags omit the live age
check; live scanner code must use latest and recheck freshness before publishing.
Options: `{maxAgeSeconds, maxFutureSeconds, now}`.

`callAtHash(client, call, snapshot)` is the strict candidate-read entry point:
`eth_call(call, {blockHash: snapshot.hash, requireCanonical: true})`. It never
falls back, including on providers without EIP-1898. Canonicality is guaranteed
only as far as the provider honors that RPC contract. Recheck the header by number
before publishing and at later observations.

`callAt` retains numeric fallback for callers permitting it, only after a structured
unsupported-hash error from this transport. It checks canonicality before and after
the numeric read. Free-form Error message matching is deliberately removed.
A numeric read cannot guarantee atomic canonical state under a transient reorg;
use `callAtHash` for live candidates.

`assertCanonical` checks both exact height and hash. `assertFresh(snapshot,
maxAgeSeconds, now = Date.now, maxFutureSeconds = 2)` checks exact millisecond
boundaries. Safe nonnegative number inputs remain accepted in supplied snapshots;
unsafe numbers are rejected. Serialize bigint values explicitly at journal boundaries.

`RpcError` exposes fixed `message`, `name`, `kind`, optional validated numeric
`status`/`code`, and optional boolean `unsupportedBlockHash`. Kinds are `rpc`,
`http`, `protocol`, `network`, `timeout`, `cap`, `queue`, `input`, `config`, `size`.
No provider message, error data, nested cause or endpoint is retained. Reorg,
stale and future errors also use fixed messages and structured kinds. Construction
argument errors use fixed TypeError messages. `redactUrl` now hides the whole URL,
including secret-bearing hostnames and query parameter names.

Run offline checks with `node --test test/rpc/*.test.mjs`.
