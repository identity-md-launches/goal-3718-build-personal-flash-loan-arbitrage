// Recursive Length Prefix encoding (Ethereum Yellow Paper, appendix B).

import { CodecError, bigIntToBytes, bytesToHex, concatBytes, hexToBytes, toBytes } from './hex.mjs';

const MAX_DEPTH = 64;

function lengthPrefix(length, offset) {
  if (length < 56) return Uint8Array.of(offset + length);
  const lenBytes = bigIntToBytes(BigInt(length));
  return concatBytes([Uint8Array.of(offset + 55 + lenBytes.length), lenBytes]);
}

function itemBytes(item) {
  if (item instanceof Uint8Array) return item;
  if (typeof item === 'string') return hexToBytes(item);
  if (typeof item === 'bigint' || typeof item === 'number') {
    if (typeof item === 'number' && !Number.isSafeInteger(item)) {
      throw new CodecError(`RLP: Number ${item} is not a safe integer; use BigInt`);
    }
    const v = BigInt(item);
    if (v < 0n) throw new CodecError(`RLP cannot encode negative integer ${v}`);
    return bigIntToBytes(v);
  }
  throw new CodecError(`RLP: unsupported item of type ${item === null ? 'null' : typeof item}`);
}

function encodeItem(item, depth) {
  if (Array.isArray(item)) {
    if (depth >= MAX_DEPTH) throw new CodecError(`RLP: nesting deeper than ${MAX_DEPTH}`);
    const parts = new Array(item.length);
    for (let i = 0; i < item.length; i++) parts[i] = encodeItem(item[i], depth + 1);
    const payload = concatBytes(parts);
    return concatBytes([lengthPrefix(payload.length, 0xc0), payload]);
  }
  const bytes = itemBytes(item);
  if (bytes.length === 1 && bytes[0] < 0x80) return Uint8Array.of(bytes[0]);
  return concatBytes([lengthPrefix(bytes.length, 0x80), bytes]);
}

/**
 * RLP-encode an item.
 * An item is: a Uint8Array (byte string); a 0x hex byte string (decoded to bytes, never
 * read as text); a non-negative BigInt or safe-integer Number (an integer: minimal
 * big-endian bytes, zero being the empty string 0x80); or an Array of items (a list).
 * @param {Uint8Array|string|bigint|number|Array} item
 * @returns {Uint8Array}
 * @throws {CodecError} for malformed hex, negative or unsafe integers and unsupported types
 */
export function rlpEncode(item) {
  return encodeItem(item, 0);
}

/**
 * RLP-encode an item and return 0x hex. Same input rules as rlpEncode.
 * @param {Uint8Array|string|bigint|number|Array} item
 * @returns {string}
 * @throws {CodecError}
 */
export function rlpEncodeHex(item) {
  return bytesToHex(encodeItem(item, 0));
}

function decodeAt(data, pos, end, depth) {
  if (pos >= end) throw new CodecError('RLP: unexpected end of input');
  const first = data[pos];
  if (first < 0x80) return { item: data.slice(pos, pos + 1), next: pos + 1 };
  const isList = first >= 0xc0;
  const base = isList ? 0xc0 : 0x80;
  let length;
  let start;
  if (first - base < 56) {
    length = first - base;
    start = pos + 1;
  } else {
    const lenOfLen = first - base - 55;
    if (pos + 1 + lenOfLen > end) throw new CodecError('RLP: length prefix runs past the input');
    if (data[pos + 1] === 0) throw new CodecError('RLP: length has leading zero bytes');
    let big = 0n;
    for (let i = 0; i < lenOfLen; i++) big = (big << 8n) | BigInt(data[pos + 1 + i]);
    if (big < 56n) throw new CodecError('RLP: long form used for a short length');
    if (big > BigInt(end)) throw new CodecError('RLP: item runs past the input');
    length = Number(big);
    start = pos + 1 + lenOfLen;
  }
  if (start + length > end) throw new CodecError('RLP: item runs past the input');
  if (!isList) {
    if (length === 1 && data[start] < 0x80) throw new CodecError('RLP: single byte below 0x80 must encode as itself');
    return { item: data.slice(start, start + length), next: start + length };
  }
  if (depth >= MAX_DEPTH) throw new CodecError(`RLP: nesting deeper than ${MAX_DEPTH}`);
  const items = [];
  let p = start;
  const listEnd = start + length;
  while (p < listEnd) {
    const r = decodeAt(data, p, listEnd, depth + 1);
    items.push(r.item);
    p = r.next;
  }
  return { item: items, next: listEnd };
}

/**
 * Decode one RLP item, strictly: non-canonical encodings and trailing bytes are rejected.
 * Byte strings come back as Uint8Array and lists as (nested) Arrays; RLP has no integer
 * type, so read integers from the bytes with bytesToBigInt.
 * @param {Uint8Array|string} data bytes or a 0x hex byte string
 * @returns {Uint8Array|Array}
 * @throws {CodecError} when the input is truncated, non-canonical or has trailing bytes
 */
export function rlpDecode(data) {
  const bytes = toBytes(data);
  const r = decodeAt(bytes, 0, bytes.length, 0);
  if (r.next !== bytes.length) throw new CodecError('RLP: trailing bytes after the item');
  return r.item;
}
