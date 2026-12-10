import { ReorgError, StaleError } from './client.mjs';

const hex = (n) => typeof n === 'number' ? n : Number.parseInt(n, 16);
/** Fetch a block identity used to pin all subsequent reads. */
export async function getPinnedBlock(client, tag = 'latest') {
  const b = await client.request('eth_getBlockByNumber', [tag, false]);
  if (!b?.hash || !b.parentHash || !b.timestamp || b.number == null) throw new Error('incomplete block returned by RPC');
  return { number: hex(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: hex(b.timestamp), baseFeePerGas: b.baseFeePerGas == null ? null : hex(b.baseFeePerGas) };
}
/** Execute eth_call at a pinned block, falling back only when EIP-1898 is refused. */
export async function callAt(client, call, pinned) {
  try { return await client.request('eth_call', [call, { blockHash: pinned.hash, requireCanonical: true }]); }
  catch (e) {
    if (!/blockhash|block hash|eip.?1898|invalid argument|unsupported/i.test(e.message ?? '')) throw e;
    const result = await client.request('eth_call', [call, `0x${pinned.number.toString(16)}`]);
    await assertCanonical(client, pinned); return result;
  }
}
/** Re-read a block number and reject a changed canonical hash. */
export async function assertCanonical(client, pinned) {
  const b = await client.request('eth_getBlockByNumber', [`0x${pinned.number.toString(16)}`, false]);
  if (!b?.hash || b.hash.toLowerCase() !== pinned.hash.toLowerCase()) throw new ReorgError(`pinned block ${pinned.number} is no longer canonical`);
  return true;
}
/** Reject evidence older than maxAgeSeconds relative to the injected/current clock. */
export function assertFresh(pinned, maxAgeSeconds, now = () => Date.now()) {
  const seconds = Number(now()) / 1000;
  if (seconds - pinned.timestamp > maxAgeSeconds) throw new StaleError(`pinned block ${pinned.number} is stale`);
  return true;
}
