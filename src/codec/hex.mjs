// Hex, byte and integer helpers for the flashscan codec.
// Built-in modules only. Every function rejects malformed input by throwing CodecError.

const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const HEX_QUANTITY_RE = /^0x[0-9a-fA-F]+$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Error thrown by every codec function on malformed input or undecodable data.
 * `name` is always "CodecError", so callers can tell codec failures from other errors.
 */
export class CodecError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'CodecError';
  }
}

function describe(value) {
  if (typeof value === 'string') {
    return value.length > 40 ? `"${value.slice(0, 40)}..." (${value.length} chars)` : `"${value}"`;
  }
  if (typeof value === 'bigint') return `${value}n`;
  if (value instanceof Uint8Array) return `Uint8Array(${value.length})`;
  if (Array.isArray(value)) return `Array(${value.length})`;
  return value === null ? 'null' : typeof value === 'object' ? 'object' : String(value);
}

/**
 * True when `value` is a 0x-prefixed hex string of whole bytes ("0x", "0x00", "0xAbCd").
 * Odd-length strings, a missing prefix and non-hex characters are all false.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isHex(value) {
  return typeof value === 'string' && HEX_BYTES_RE.test(value);
}

/**
 * Decode a 0x-prefixed, even-length hex string into bytes.
 * @param {string} hex e.g. "0xdeadbeef"; "0x" gives an empty array
 * @returns {Uint8Array}
 * @throws {CodecError} when the prefix is missing, the length is odd or a character is not hex
 */
export function hexToBytes(hex) {
  if (!isHex(hex)) throw new CodecError(`invalid hex byte string: ${describe(hex)}`);
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0, j = 2; i < out.length; i++, j += 2) {
    out[i] = Number.parseInt(hex.slice(j, j + 2), 16);
  }
  return out;
}

/**
 * Encode bytes as a lowercase 0x-prefixed hex string.
 * @param {Uint8Array} bytes
 * @returns {string}
 * @throws {CodecError} when `bytes` is not a Uint8Array
 */
export function bytesToHex(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new CodecError(`expected Uint8Array, got ${describe(bytes)}`);
  let out = '0x';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

/**
 * Accept either a Uint8Array (returned as is) or a 0x hex byte string (decoded).
 * @param {Uint8Array|string} value
 * @returns {Uint8Array}
 * @throws {CodecError} for anything else, including malformed hex
 */
export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return hexToBytes(value);
  throw new CodecError(`expected bytes (Uint8Array or 0x hex string), got ${describe(value)}`);
}

/**
 * Concatenate byte arrays into one new Uint8Array.
 * @param {Uint8Array[]} parts
 * @returns {Uint8Array}
 * @throws {CodecError} when `parts` is not an array of Uint8Array
 */
export function concatBytes(parts) {
  if (!Array.isArray(parts)) throw new CodecError('concatBytes expects an array of Uint8Array');
  let total = 0;
  for (const p of parts) {
    if (!(p instanceof Uint8Array)) throw new CodecError(`concatBytes: expected Uint8Array, got ${describe(p)}`);
    total += p.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/**
 * Parse a 0x-prefixed hex quantity ("0x0", "0x1a", "0x000f") into a non-negative BigInt.
 * Unlike hexToBytes this accepts odd lengths, as JSON-RPC quantities have them.
 * @param {string} hex
 * @returns {bigint}
 * @throws {CodecError} when the prefix is missing, there are no digits ("0x") or a character is not hex
 */
export function hexToBigInt(hex) {
  if (typeof hex !== 'string' || !HEX_QUANTITY_RE.test(hex)) {
    throw new CodecError(`invalid hex quantity: ${describe(hex)}`);
  }
  return BigInt(hex);
}

/**
 * Format a non-negative BigInt as a minimal JSON-RPC hex quantity ("0x0", "0x1a").
 * @param {bigint} value
 * @returns {string}
 * @throws {CodecError} when `value` is not a BigInt or is negative
 */
export function bigIntToHex(value) {
  if (typeof value !== 'bigint') throw new CodecError(`expected BigInt, got ${describe(value)}`);
  if (value < 0n) throw new CodecError(`cannot format negative value ${value} as a hex quantity`);
  return '0x' + value.toString(16);
}

/**
 * Big-endian bytes of a non-negative BigInt.
 * Without `length` the result is minimal (0n gives an empty array, as RLP wants);
 * with `length` it is left-padded with zeros to exactly that many bytes.
 * @param {bigint} value
 * @param {number} [length]
 * @returns {Uint8Array}
 * @throws {CodecError} when `value` is not a non-negative BigInt or does not fit in `length` bytes
 */
export function bigIntToBytes(value, length) {
  if (typeof value !== 'bigint') throw new CodecError(`expected BigInt, got ${describe(value)}`);
  if (value < 0n) throw new CodecError(`cannot encode negative value ${value} as bytes`);
  let hex = value === 0n ? '' : value.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const minimal = hex.length / 2;
  if (length === undefined) return hexToBytes('0x' + hex);
  if (!Number.isSafeInteger(length) || length < 0) throw new CodecError(`invalid byte length ${describe(length)}`);
  if (minimal > length) throw new CodecError(`value ${value} does not fit in ${length} bytes`);
  return hexToBytes('0x' + hex.padStart(length * 2, '0'));
}

/**
 * Interpret bytes as a big-endian unsigned integer. An empty array is 0n.
 * @param {Uint8Array} bytes
 * @returns {bigint}
 * @throws {CodecError} when `bytes` is not a Uint8Array
 */
export function bytesToBigInt(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new CodecError(`expected Uint8Array, got ${describe(bytes)}`);
  return bytes.length === 0 ? 0n : BigInt(bytesToHex(bytes));
}

/**
 * Coerce an integer input to BigInt without ever losing precision.
 * BigInt passes through. A Number is accepted only when Number.isSafeInteger holds
 * (so small fields such as a fee tier or tick spacing can be written as literals);
 * fractions, NaN, unsafe magnitudes, strings and everything else throw.
 * Codec outputs are always BigInt, never Number.
 * @param {bigint|number} value
 * @param {string} [what] name used in the error message
 * @returns {bigint}
 * @throws {CodecError}
 */
export function toBigInt(value, what = 'integer') {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new CodecError(`${what}: expected BigInt (or a safe integer Number), got ${describe(value)}`);
}

/**
 * UTF-8 encode a JavaScript string.
 * @param {string} text
 * @returns {Uint8Array}
 * @throws {CodecError} when `text` is not a string or holds a lone surrogate
 */
export function utf8ToBytes(text) {
  if (typeof text !== 'string') throw new CodecError(`expected string, got ${describe(text)}`);
  if (!text.isWellFormed()) throw new CodecError('string holds a lone surrogate and has no UTF-8 encoding');
  return utf8Encoder.encode(text);
}

/**
 * Decode UTF-8 bytes into a string, strictly: invalid sequences throw instead of becoming U+FFFD.
 * @param {Uint8Array} bytes
 * @returns {string}
 * @throws {CodecError} when the bytes are not valid UTF-8
 */
export function bytesToUtf8(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new CodecError(`expected Uint8Array, got ${describe(bytes)}`);
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    throw new CodecError('bytes are not valid UTF-8');
  }
}
