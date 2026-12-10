// EIP-1559 (type 2) transaction serialization, for SIZING ONLY.
// flashscan never signs or sends anything: there is no key handling in this file or
// anywhere else in the codec. The bytes produced here feed the Base L1 data fee
// estimate, which is charged on the size and content of the signed transaction.

import { CodecError, bytesToBigInt, bytesToHex, concatBytes, hexToBigInt, toBigInt, toBytes, utf8ToBytes } from './hex.mjs';
import { normalizeAddress } from './address.mjs';
import { keccak256Bytes } from './keccak.mjs';
import { rlpEncode } from './rlp.mjs';

const UINT256_MAX = (1n << 256n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;

function placeholderScalar(label) {
  const bytes = keccak256Bytes(utf8ToBytes(label));
  // Force a full 32-byte scalar: the top byte must not be zero, or RLP would trim it.
  if (bytes[0] === 0) bytes[0] = 0x01;
  return bytesToBigInt(bytes);
}

/**
 * The stand-in signature serializeEip1559 uses when none is given: yParity 1 and two
 * full-length 32-byte scalars. r and s are keccak256 of fixed labels
 * ("flashscan placeholder signature r" / "... s"), so they are deterministic and
 * incompressible like a real signature (the Base L1 fee compresses the transaction,
 * and repeated filler bytes would undercount it). It was produced without any key
 * and authorizes nothing; a transaction carrying it must never be broadcast.
 * @type {Readonly<{yParity: bigint, r: bigint, s: bigint}>}
 */
export const PLACEHOLDER_SIGNATURE = Object.freeze({
  yParity: 1n,
  r: placeholderScalar('flashscan placeholder signature r'),
  s: placeholderScalar('flashscan placeholder signature s'),
});

function uintField(tx, name, max, fallback) {
  let v = tx[name];
  if (v === undefined || v === null) {
    if (fallback === undefined) throw new CodecError(`serializeEip1559: tx.${name} is required`);
    v = fallback;
  }
  const big = toBigInt(v, `tx.${name}`);
  if (big < 0n || big > max) throw new CodecError(`serializeEip1559: tx.${name} out of range: ${big}`);
  return big;
}

function scalar(value, name) {
  const big = typeof value === 'string' ? hexToBigInt(value) : toBigInt(value, `signature.${name}`);
  if (big < 0n || big > UINT256_MAX) throw new CodecError(`serializeEip1559: signature.${name} out of range`);
  return big;
}

function accessListItems(list) {
  if (!Array.isArray(list)) throw new CodecError('serializeEip1559: tx.accessList must be an array');
  return list.map((entry, i) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CodecError(`serializeEip1559: accessList[${i}] must be { address, storageKeys }`);
    }
    const keys = entry.storageKeys;
    if (!Array.isArray(keys)) throw new CodecError(`serializeEip1559: accessList[${i}].storageKeys must be an array`);
    return [
      toBytes(normalizeAddress(entry.address)),
      keys.map((k, j) => {
        const b = toBytes(k);
        if (b.length !== 32) throw new CodecError(`serializeEip1559: accessList[${i}].storageKeys[${j}] must be 32 bytes`);
        return b;
      }),
    ];
  });
}

/**
 * Serialize an EIP-1559 transaction to the exact bytes its signed form has on the wire:
 * 0x02 || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to, value,
 * data, accessList, yParity, r, s]).
 *
 * This is for measuring size (the Base L1 data fee), not for signing: the function takes
 * no key and computes no signature. Give the signature of an already-signed transaction
 * to reproduce its bytes, or omit it and PLACEHOLDER_SIGNATURE is used, which has the
 * length of a real signature and is valid for nothing.
 *
 * @param {object} tx
 * @param {bigint|number} tx.chainId required (8453 for Base mainnet)
 * @param {bigint|number} tx.nonce required
 * @param {bigint|number} tx.maxPriorityFeePerGas required, wei
 * @param {bigint|number} tx.maxFeePerGas required, wei
 * @param {bigint|number} tx.gasLimit required
 * @param {string|null} [tx.to] address (EIP-55 checked when mixed-case); null or absent for contract creation
 * @param {bigint|number} [tx.value] wei, default 0n
 * @param {string|Uint8Array} [tx.data] calldata as 0x hex or bytes, default empty
 * @param {Array<{address: string, storageKeys: Array<string|Uint8Array>}>} [tx.accessList] default empty
 * @param {{yParity: bigint|number, r: bigint|string, s: bigint|string}} [signature]
 *   yParity is 0 or 1; r and s are BigInt or 0x hex quantities
 * @returns {Uint8Array} the serialized transaction; its length is the transaction's size in bytes
 * @throws {CodecError} when a required field is missing or any field is malformed or out of range
 */
export function serializeEip1559(tx, signature) {
  if (tx === null || typeof tx !== 'object') throw new CodecError('serializeEip1559: tx must be an object');
  const sig = signature === undefined || signature === null ? PLACEHOLDER_SIGNATURE : signature;
  if (typeof sig !== 'object') throw new CodecError('serializeEip1559: signature must be { yParity, r, s }');
  const yParity = toBigInt(sig.yParity, 'signature.yParity');
  if (yParity !== 0n && yParity !== 1n) throw new CodecError('serializeEip1559: signature.yParity must be 0 or 1');

  const to = tx.to === undefined || tx.to === null ? new Uint8Array(0) : toBytes(normalizeAddress(tx.to));
  const data = tx.data === undefined || tx.data === null ? new Uint8Array(0) : toBytes(tx.data);

  const payload = rlpEncode([
    uintField(tx, 'chainId', UINT64_MAX),
    uintField(tx, 'nonce', UINT64_MAX),
    uintField(tx, 'maxPriorityFeePerGas', UINT256_MAX),
    uintField(tx, 'maxFeePerGas', UINT256_MAX),
    uintField(tx, 'gasLimit', UINT64_MAX),
    to,
    uintField(tx, 'value', UINT256_MAX, 0n),
    data,
    accessListItems(tx.accessList ?? []),
    yParity,
    scalar(sig.r, 'r'),
    scalar(sig.s, 's'),
  ]);
  return concatBytes([Uint8Array.of(0x02), payload]);
}

/**
 * serializeEip1559 with the result as 0x hex. Same arguments and errors.
 * @param {object} tx see serializeEip1559
 * @param {{yParity: bigint|number, r: bigint|string, s: bigint|string}} [signature]
 * @returns {string}
 * @throws {CodecError}
 */
export function serializeEip1559Hex(tx, signature) {
  return bytesToHex(serializeEip1559(tx, signature));
}
