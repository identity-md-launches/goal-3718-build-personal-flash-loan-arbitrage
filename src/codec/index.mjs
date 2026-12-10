/**
 * flashscan codec: the encoding library. Plain JavaScript, built-in modules only.
 *
 * Import everything from here:
 *   import { encodeCall, decodeResult, keccak256 } from '../codec/index.mjs';
 *
 * Conventions that hold for every export:
 *  - Integers are BigInt. Decoders only ever return BigInt; encoders also accept a
 *    Number when Number.isSafeInteger holds, and throw on any other Number.
 *  - Byte strings are 0x-prefixed lowercase hex on output; inputs may be 0x hex or Uint8Array.
 *    A JavaScript string given where bytes are expected is always read as hex, never as text.
 *  - Malformed input throws CodecError; nothing is silently truncated, padded or coerced.
 *  - Nothing here signs: there is no private-key code. serializeEip1559 only lays out bytes.
 *
 * Each export carries its full JSDoc at its definition in the module named beside it.
 */

/**
 * Hex, bytes and integers (hex.mjs).
 *
 * class CodecError extends Error
 * isHex(value: unknown): boolean
 * hexToBytes(hex: string): Uint8Array
 * bytesToHex(bytes: Uint8Array): string
 * toBytes(value: Uint8Array|string): Uint8Array
 * concatBytes(parts: Uint8Array[]): Uint8Array
 * hexToBigInt(hex: string): bigint
 * bigIntToHex(value: bigint): string
 * bigIntToBytes(value: bigint, length?: number): Uint8Array
 * bytesToBigInt(bytes: Uint8Array): bigint
 * toBigInt(value: bigint|number, what?: string): bigint
 * utf8ToBytes(text: string): Uint8Array
 * bytesToUtf8(bytes: Uint8Array): string
 */
export {
  CodecError,
  isHex,
  hexToBytes,
  bytesToHex,
  toBytes,
  concatBytes,
  hexToBigInt,
  bigIntToHex,
  bigIntToBytes,
  bytesToBigInt,
  toBigInt,
  utf8ToBytes,
  bytesToUtf8,
} from './hex.mjs';

/**
 * Keccak (keccak.mjs).
 *
 * keccak256(data: Uint8Array|string): string        hex in (never text), 0x hex out
 * keccak256Bytes(data: Uint8Array|string): Uint8Array
 * keccak256Utf8(text: string): string
 * sha3_256(data: Uint8Array|string): string         NIST variant, for self-checks only
 */
export { keccak256, keccak256Bytes, keccak256Utf8, sha3_256 } from './keccak.mjs';

/**
 * Addresses and EIP-55 (address.mjs).
 *
 * isAddress(value: unknown): boolean                 shape only
 * isChecksumAddress(value: unknown): boolean         exact EIP-55 case
 * toChecksumAddress(address: string): string         converts, ignores input case
 * normalizeAddress(address: string): string          validates, rejects a wrong checksum
 */
export { isAddress, isChecksumAddress, toChecksumAddress, normalizeAddress } from './address.mjs';

/**
 * Contract ABI (abi.mjs).
 *
 * selector(signature: string): string                4 bytes, 0x hex
 * eventTopic(signature: string): string              32 bytes, 0x hex
 * canonicalSignature(signature: string): string
 * encodeParameters(types: string[]|string, values: Array): string
 * encodeCall(signature: string, args?: Array): string
 * decodeResult(types: string[]|string, data: string|Uint8Array): Array
 * decodeCall(signature: string, calldata: string|Uint8Array): Array
 */
export {
  selector,
  eventTopic,
  canonicalSignature,
  encodeParameters,
  encodeCall,
  decodeResult,
  decodeCall,
} from './abi.mjs';

/**
 * RLP (rlp.mjs).
 *
 * rlpEncode(item: Uint8Array|string|bigint|number|Array): Uint8Array
 * rlpEncodeHex(item: Uint8Array|string|bigint|number|Array): string
 * rlpDecode(data: Uint8Array|string): Uint8Array|Array
 */
export { rlpEncode, rlpEncodeHex, rlpDecode } from './rlp.mjs';

/**
 * Type-2 transaction bytes, for sizing the L1 data fee only (tx.mjs).
 *
 * serializeEip1559(tx: object, signature?: {yParity, r, s}): Uint8Array
 * serializeEip1559Hex(tx: object, signature?: {yParity, r, s}): string
 * PLACEHOLDER_SIGNATURE: Readonly<{yParity: bigint, r: bigint, s: bigint}>
 */
export { serializeEip1559, serializeEip1559Hex, PLACEHOLDER_SIGNATURE } from './tx.mjs';
