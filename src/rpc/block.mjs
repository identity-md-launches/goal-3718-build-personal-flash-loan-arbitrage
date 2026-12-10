import { RpcError, ReorgError, StaleError, FutureBlockError } from './client.mjs';

const hashPattern = /^0x[0-9a-fA-F]{64}$/;
const fail = () => { throw new RpcError('', { kind: 'protocol' }); };
/** Ethereum quantities are canonical, nonnegative, at most uint256; never parseInt. */
export function parseQuantity(value) {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(value)) fail();
  return BigInt(value);
}
const quantity = value => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'bigint' && value >= 0n && value < 1n << 256n) return value;
  fail();
};
const hash = value => {
  if (typeof value !== 'string' || !hashPattern.test(value)) fail();
  return value.toLowerCase();
};
const identity = pinned => ({ number: quantity(pinned?.number), hash: hash(pinned?.hash) });
const header = b => {
  if (!b || typeof b !== 'object') fail();
  return { number: parseQuantity(b.number), hash: hash(b.hash), parentHash: hash(b.parentHash),
    timestamp: parseQuantity(b.timestamp), baseFeePerGas: b.baseFeePerGas == null ? null : parseQuantity(b.baseFeePerGas) };
};

/**
 * Capture a complete L2 header. `pending`/Flashblocks are never snapshots.
 * Latest is a live-scanner boundary: default age 30s and future tolerance 2s.
 * Explicit historical numbers and safe/finalized tags do not impose live age.
 * Snapshot quantities are bigint, as specified by docs/ARCHITECTURE.md.
 */
export async function getPinnedBlock(client, tag = 'latest', {
  maxAgeSeconds = 30, maxFutureSeconds = 2, now = () => Date.now(),
} = {}) {
  if (!['latest', 'safe', 'finalized', 'earliest'].includes(tag)) parseQuantity(tag);
  const pinned = header(await client.request('eth_getBlockByNumber', [tag, false]));
  if (typeof tag === 'string' && tag.startsWith('0x') && pinned.number !== parseQuantity(tag)) fail();
  if (tag === 'latest') assertFresh(pinned, maxAgeSeconds, now, maxFutureSeconds);
  return pinned;
}

/** Strict EIP-1898 read. No numeric/tag fallback, including on unsupported providers. */
export async function callAtHash(client, call, snapshot) {
  const pinned = identity(snapshot);
  return client.request('eth_call', [call, { blockHash: pinned.hash, requireCanonical: true }]);
}

/**
 * Compatibility entry point for callers permitting numeric fallback. Only a
 * classified unsupported-hash error permits it. Both sides of a numeric read
 * are checked; this still cannot give EIP-1898's atomic canonical-state guarantee.
 * Live candidate reads must use callAtHash instead.
 */
export async function callAt(client, call, snapshot) {
  const pinned = identity(snapshot);
  try { return await callAtHash(client, call, pinned); }
  catch (error) {
    if (!(error instanceof RpcError) || error.unsupportedBlockHash !== true) throw error;
    await assertCanonical(client, pinned);
    const result = await client.request('eth_call', [call, `0x${pinned.number.toString(16)}`]);
    await assertCanonical(client, pinned);
    return result;
  }
}

/** Re-read by exact number, rejecting a missing/replaced block and wrong heights. */
export async function assertCanonical(client, snapshot) {
  const pinned = identity(snapshot);
  const b = await client.request('eth_getBlockByNumber', [`0x${pinned.number.toString(16)}`, false]);
  if (b === null) throw new ReorgError();
  const observed = header(b);
  if (observed.number !== pinned.number || observed.hash !== pinned.hash) throw new ReorgError();
  return true;
}

/** Check wall time in exact milliseconds; no float conversion of chain quantities. */
export function assertFresh(pinned, maxAgeSeconds, now = () => Date.now(), maxFutureSeconds = 2) {
  const timestamp = quantity(pinned?.timestamp);
  const age = quantity(maxAgeSeconds), future = quantity(maxFutureSeconds);
  const time = now();
  const value = time instanceof Date ? time.getTime() : time;
  const ms = quantity(value);
  const blockMs = timestamp * 1000n;
  if (blockMs > ms + future * 1000n) throw new FutureBlockError();
  if (ms > blockMs + age * 1000n) throw new StaleError();
  return true;
}
