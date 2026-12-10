// Solidity contract ABI encoding and decoding (the "ABI v2" head/tail scheme).
//
// Value mapping, encode input -> decode output:
//   uintN / intN  BigInt (a safe-integer Number is also accepted on input) -> BigInt, always
//   address       0x + 40 hex (EIP-55 checked when mixed-case)             -> EIP-55 string
//   bool          true | false                                             -> boolean
//   bytesN        0x hex or Uint8Array of exactly N bytes                  -> 0x hex string
//   bytes         0x hex or Uint8Array                                     -> 0x hex string
//   string        JavaScript string                                        -> string (strict UTF-8)
//   T[] / T[k]    Array                                                    -> Array
//   (T1,T2,...)   Array, positional                                        -> Array, positional

import {
  CodecError,
  bigIntToBytes,
  bytesToBigInt,
  bytesToHex,
  bytesToUtf8,
  concatBytes,
  toBigInt,
  toBytes,
  utf8ToBytes,
} from './hex.mjs';
import { normalizeAddress, toChecksumAddress } from './address.mjs';
import { keccak256Bytes } from './keccak.mjs';

const MAX_TYPE_DEPTH = 32;
const MAX_FIXED_ARRAY = 1_000_000;
const CACHE_LIMIT = 2048;
const typeCache = new Map();
const signatureCache = new Map();

// ---------------------------------------------------------------- type parsing

function finish(node) {
  switch (node.kind) {
    case 'bytes':
    case 'string':
      node.dynamic = true;
      node.size = 32;
      break;
    case 'array':
      node.dynamic = node.length === null || node.base.dynamic;
      node.size = node.dynamic ? 32 : node.base.size * node.length;
      break;
    case 'tuple':
      node.dynamic = node.components.some((c) => c.dynamic);
      node.size = node.dynamic ? 32 : node.components.reduce((n, c) => n + c.size, 0);
      break;
    default:
      node.dynamic = false;
      node.size = 32;
  }
  return Object.freeze(node);
}

function elementary(name, whole) {
  if (name === 'address' || name === 'bool' || name === 'string' || name === 'bytes') return finish({ kind: name });
  let m = /^(u?)int([1-9][0-9]*)?$/.exec(name);
  if (m) {
    const bits = m[2] === undefined ? 256 : Number(m[2]);
    if (bits > 256 || bits % 8 !== 0) throw new CodecError(`invalid integer width in type "${whole}"`);
    return finish({ kind: m[1] ? 'uint' : 'int', bits });
  }
  m = /^bytes([1-9][0-9]*)$/.exec(name);
  if (m) {
    const size = Number(m[1]);
    if (size > 32) throw new CodecError(`invalid fixed bytes size in type "${whole}"`);
    return finish({ kind: 'bytesN', width: size });
  }
  throw new CodecError(`unknown type "${name}" in "${whole}"`);
}

function parseList(p, depth) {
  // p.i is at '('
  p.i++;
  const out = [];
  if (p.s[p.i] === ')') {
    p.i++;
    return out;
  }
  for (;;) {
    out.push(parseAt(p, depth));
    const c = p.s[p.i++];
    if (c === ')') return out;
    if (c !== ',') throw new CodecError(`malformed type list in "${p.s}" at position ${p.i - 1}`);
  }
}

function parseAt(p, depth) {
  if (depth > MAX_TYPE_DEPTH) throw new CodecError(`type nested deeper than ${MAX_TYPE_DEPTH}: "${p.s.slice(0, 64)}"`);
  let node;
  if (p.s.startsWith('tuple(', p.i)) p.i += 5;
  if (p.s[p.i] === '(') {
    const components = parseList(p, depth + 1);
    if (components.length === 0) throw new CodecError(`empty tuple type in "${p.s}"`);
    node = finish({ kind: 'tuple', components: Object.freeze(components) });
  } else {
    const re = /[a-z][a-z0-9]*/y;
    re.lastIndex = p.i;
    const m = re.exec(p.s);
    if (!m) throw new CodecError(`malformed type "${p.s}" at position ${p.i}`);
    p.i += m[0].length;
    node = elementary(m[0], p.s);
  }
  while (p.s[p.i] === '[') {
    const re = /\[([1-9][0-9]{0,6})?\]/y;
    re.lastIndex = p.i;
    const m = re.exec(p.s);
    if (!m) throw new CodecError(`malformed array suffix in "${p.s}" at position ${p.i}`);
    p.i += m[0].length;
    const length = m[1] === undefined ? null : Number(m[1]);
    if (length !== null && length > MAX_FIXED_ARRAY) throw new CodecError(`fixed array too long in "${p.s}"`);
    if (++depth > MAX_TYPE_DEPTH) throw new CodecError(`type nested deeper than ${MAX_TYPE_DEPTH}`);
    node = finish({ kind: 'array', base: node, length });
  }
  return node;
}

function remember(cache, key, value) {
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, value);
  return value;
}

function parseType(type) {
  if (typeof type !== 'string') throw new CodecError(`ABI type must be a string, got ${typeof type}`);
  const cached = typeCache.get(type);
  if (cached) return cached;
  const p = { s: type, i: 0 };
  const node = parseAt(p, 0);
  if (p.i !== type.length) throw new CodecError(`malformed type "${type}" at position ${p.i}`);
  return remember(typeCache, type, node);
}

function parseTypes(types) {
  if (typeof types === 'string') {
    // A comma-separated list, e.g. "uint256,address" or "(uint160,int24)[]".
    if (types === '') return [];
    const p = { s: `(${types})`, i: 0 };
    const nodes = parseList(p, 1);
    if (p.i !== p.s.length) throw new CodecError(`malformed type list "${types}"`);
    return nodes;
  }
  if (!Array.isArray(types)) throw new CodecError('ABI types must be an array of type strings or a comma-separated string');
  return types.map(parseType);
}

function canonical(node) {
  switch (node.kind) {
    case 'uint':
    case 'int':
      return node.kind + node.bits;
    case 'bytesN':
      return 'bytes' + node.width;
    case 'array':
      return `${canonical(node.base)}[${node.length === null ? '' : node.length}]`;
    case 'tuple':
      return `(${node.components.map(canonical).join(',')})`;
    default:
      return node.kind;
  }
}

function parseSignature(signature) {
  if (typeof signature !== 'string') throw new CodecError(`signature must be a string, got ${typeof signature}`);
  const cached = signatureCache.get(signature);
  if (cached) return cached;
  const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(signature);
  if (!m || signature[m[0].length] !== '(') {
    throw new CodecError(`malformed signature "${signature.slice(0, 80)}": expected name(type,...)`);
  }
  const p = { s: signature, i: m[0].length };
  const inputs = parseList(p, 1);
  if (p.i !== signature.length) throw new CodecError(`malformed signature "${signature.slice(0, 80)}" at position ${p.i}`);
  const canon = `${m[0]}(${inputs.map(canonical).join(',')})`;
  const hash = keccak256Bytes(utf8ToBytes(canon));
  return remember(signatureCache, signature, Object.freeze({ name: m[0], inputs, canonical: canon, hash }));
}

// ---------------------------------------------------------------- encoding

function word(value) {
  return bigIntToBytes(value, 32);
}

function padRight32(bytes) {
  const rem = bytes.length % 32;
  if (rem === 0) return bytes;
  const out = new Uint8Array(bytes.length + 32 - rem);
  out.set(bytes);
  return out;
}

function encodeSeq(count, nodeAt, values, path) {
  let headLen = 0;
  for (let i = 0; i < count; i++) headLen += nodeAt(i).size;
  const heads = new Array(count);
  const tails = [];
  let tailOffset = headLen;
  for (let i = 0; i < count; i++) {
    const node = nodeAt(i);
    const enc = encodeValue(node, values[i], `${path}[${i}]`);
    if (node.dynamic) {
      heads[i] = word(BigInt(tailOffset));
      tails.push(enc);
      tailOffset += enc.length;
    } else {
      heads[i] = enc;
    }
  }
  return concatBytes(heads.concat(tails));
}

function encodeValue(node, value, path) {
  switch (node.kind) {
    case 'uint': {
      const v = toBigInt(value, `${path} (uint${node.bits})`);
      if (v < 0n || v >> BigInt(node.bits) !== 0n) throw new CodecError(`${path}: ${v} out of range for uint${node.bits}`);
      return word(v);
    }
    case 'int': {
      const v = toBigInt(value, `${path} (int${node.bits})`);
      if (BigInt.asIntN(node.bits, v) !== v) throw new CodecError(`${path}: ${v} out of range for int${node.bits}`);
      return word(BigInt.asUintN(256, v));
    }
    case 'address': {
      let addr;
      try {
        addr = normalizeAddress(value);
      } catch (e) {
        throw new CodecError(`${path}: ${e.message}`);
      }
      return word(BigInt(addr));
    }
    case 'bool':
      if (typeof value !== 'boolean') throw new CodecError(`${path}: bool expects true or false, got ${typeof value}`);
      return word(value ? 1n : 0n);
    case 'bytesN': {
      const b = bytesOf(value, path);
      if (b.length !== node.width) throw new CodecError(`${path}: bytes${node.width} expects ${node.width} bytes, got ${b.length}`);
      return padRight32(b);
    }
    case 'bytes': {
      const b = bytesOf(value, path);
      return concatBytes([word(BigInt(b.length)), padRight32(b)]);
    }
    case 'string': {
      if (typeof value !== 'string') throw new CodecError(`${path}: string expects a string, got ${typeof value}`);
      const b = utf8ToBytes(value);
      return concatBytes([word(BigInt(b.length)), padRight32(b)]);
    }
    case 'array': {
      if (!Array.isArray(value)) throw new CodecError(`${path}: ${canonical(node)} expects an Array`);
      if (node.length !== null && value.length !== node.length) {
        throw new CodecError(`${path}: ${canonical(node)} expects ${node.length} elements, got ${value.length}`);
      }
      const body = encodeSeq(value.length, () => node.base, value, path);
      return node.length === null ? concatBytes([word(BigInt(value.length)), body]) : body;
    }
    case 'tuple': {
      if (!Array.isArray(value)) throw new CodecError(`${path}: tuple ${canonical(node)} expects an Array of its components in order`);
      if (value.length !== node.components.length) {
        throw new CodecError(`${path}: tuple ${canonical(node)} expects ${node.components.length} components, got ${value.length}`);
      }
      return encodeSeq(value.length, (i) => node.components[i], value, path);
    }
    default:
      throw new CodecError(`${path}: unsupported type kind ${node.kind}`);
  }
}

function bytesOf(value, path) {
  try {
    return toBytes(value);
  } catch (e) {
    throw new CodecError(`${path}: ${e.message}`);
  }
}

function encodeNodes(nodes, values, path) {
  if (!Array.isArray(values)) throw new CodecError(`${path}: values must be an Array`);
  if (values.length !== nodes.length) {
    throw new CodecError(`${path}: expected ${nodes.length} value(s), got ${values.length}`);
  }
  return encodeSeq(nodes.length, (i) => nodes[i], values, path);
}

// ---------------------------------------------------------------- decoding

function readWord(ctx, pos) {
  if (pos + 32 > ctx.data.length) {
    throw new CodecError(`ABI data too short: need 32 bytes at offset ${pos}, have ${ctx.data.length} in total`);
  }
  return bytesToBigInt(ctx.data.subarray(pos, pos + 32));
}

function readBounded(ctx, pos, base, what) {
  // A length or offset: must land inside the data before it becomes a Number.
  const w = readWord(ctx, pos);
  const abs = w + BigInt(base);
  if (abs > BigInt(ctx.data.length)) throw new CodecError(`ABI ${what} ${w} at offset ${pos} points past the data`);
  return Number(w);
}

function decodeSeq(count, nodeAt, ctx, base) {
  const out = new Array(count);
  let pos = base;
  for (let i = 0; i < count; i++) {
    const node = nodeAt(i);
    if (node.dynamic) {
      out[i] = decodeValue(node, ctx, base + readBounded(ctx, pos, base, 'offset'));
      pos += 32;
    } else {
      out[i] = decodeValue(node, ctx, pos);
      pos += node.size;
    }
  }
  return out;
}

function decodeValue(node, ctx, pos) {
  if (node.kind !== 'tuple' && !(node.kind === 'array' && node.length !== null) && --ctx.budget < 0) {
    // Every leaf, bytes/string and dynamic array occupies at least one word of its own in an
    // honest encoding; tuples and fixed arrays are only made of such values.
    throw new CodecError('ABI data reuses the same region for more values than it has words (malformed or hostile)');
  }
  switch (node.kind) {
    case 'uint': {
      const w = readWord(ctx, pos);
      if (w >> BigInt(node.bits) !== 0n) throw new CodecError(`ABI word at offset ${pos} is out of range for uint${node.bits}`);
      return w;
    }
    case 'int': {
      const v = BigInt.asIntN(256, readWord(ctx, pos));
      if (BigInt.asIntN(node.bits, v) !== v) throw new CodecError(`ABI word at offset ${pos} is out of range for int${node.bits}`);
      return v;
    }
    case 'address': {
      const w = readWord(ctx, pos);
      if (w >> 160n !== 0n) throw new CodecError(`ABI word at offset ${pos} has dirty upper bytes for address`);
      return toChecksumAddress(bytesToHex(ctx.data.subarray(pos + 12, pos + 32)));
    }
    case 'bool': {
      const w = readWord(ctx, pos);
      if (w > 1n) throw new CodecError(`ABI word at offset ${pos} is not a bool (0 or 1)`);
      return w === 1n;
    }
    case 'bytesN': {
      readWord(ctx, pos);
      for (let i = pos + node.width; i < pos + 32; i++) {
        if (ctx.data[i] !== 0) throw new CodecError(`ABI word at offset ${pos} has dirty padding for bytes${node.width}`);
      }
      return bytesToHex(ctx.data.subarray(pos, pos + node.width));
    }
    case 'bytes':
    case 'string': {
      const len = readBounded(ctx, pos, pos + 32, 'length');
      const body = ctx.data.subarray(pos + 32, pos + 32 + len);
      return node.kind === 'bytes' ? bytesToHex(body) : bytesToUtf8(body);
    }
    case 'array': {
      let count = node.length;
      let start = pos;
      if (count === null) {
        count = readBounded(ctx, pos, pos + 32, 'array length');
        start = pos + 32;
      }
      if (count * node.base.size > ctx.data.length - start) {
        throw new CodecError(`ABI array of ${count} element(s) at offset ${pos} does not fit in the data`);
      }
      return decodeSeq(count, () => node.base, ctx, start);
    }
    case 'tuple':
      return decodeSeq(node.components.length, (i) => node.components[i], ctx, pos);
    default:
      throw new CodecError(`unsupported type kind ${node.kind}`);
  }
}

function decodeNodes(nodes, data) {
  if (nodes.length === 0) return [];
  const ctx = { data, budget: Math.floor(data.length / 32) };
  return decodeSeq(nodes.length, (i) => nodes[i], ctx, 0);
}

// ---------------------------------------------------------------- public API

/**
 * Canonical form of a function or event signature, as hashed for selectors and topics:
 * `uint`/`int` become `uint256`/`int256` and a `tuple(...)` prefix is dropped.
 * Parameter names, whitespace, `returns` clauses and unknown types are rejected.
 * @param {string} signature e.g. "transfer(address,uint)"
 * @returns {string} e.g. "transfer(address,uint256)"
 * @throws {CodecError} when the signature is malformed
 */
export function canonicalSignature(signature) {
  return parseSignature(signature).canonical;
}

/**
 * The 4-byte function selector: the first four bytes of keccak256 of the canonical signature.
 * selector("transfer(address,uint256)") is "0xa9059cbb".
 * @param {string} signature "name(type,...)" with ABI types only; tuples as "(t1,t2)"
 * @returns {string} "0x" and 8 lowercase hex characters
 * @throws {CodecError} when the signature is malformed
 */
export function selector(signature) {
  return bytesToHex(parseSignature(signature).hash.subarray(0, 4));
}

/**
 * The 32-byte topic0 of an event: keccak256 of its canonical signature.
 * @param {string} signature e.g. "Transfer(address,address,uint256)"
 * @returns {string} "0x" and 64 lowercase hex characters
 * @throws {CodecError} when the signature is malformed
 */
export function eventTopic(signature) {
  return bytesToHex(parseSignature(signature).hash);
}

/**
 * ABI-encode a list of values (no selector), as Solidity's abi.encode does.
 * See the value mapping at the top of abi.mjs; integers are BigInt.
 * @param {string[]|string} types array of type strings, or one comma-separated string
 * @param {Array} values one value per type; tuples and arrays are (nested) Arrays
 * @returns {string} 0x hex
 * @throws {CodecError} for unknown types, a wrong value count, out-of-range integers,
 *   malformed addresses, hex or strings, and wrong array or tuple lengths
 */
export function encodeParameters(types, values) {
  return bytesToHex(encodeNodes(parseTypes(types), values, 'args'));
}

/**
 * Calldata for a function call: selector(signature) followed by the ABI-encoded arguments.
 * encodeCall("transfer(address,uint256)", [to, 10n ** 18n])
 * encodeCall("aggregate3((address,bool,bytes)[])", [[[target, true, "0x18160ddd"]]])
 * @param {string} signature "name(type,...)"
 * @param {Array} [args] one value per parameter, default none
 * @returns {string} 0x hex calldata
 * @throws {CodecError} for a malformed signature or arguments that do not fit it
 */
export function encodeCall(signature, args = []) {
  const sig = parseSignature(signature);
  return bytesToHex(concatBytes([sig.hash.subarray(0, 4), encodeNodes(sig.inputs, args, sig.name)]));
}

/**
 * Decode ABI-encoded data, such as the return data of an eth_call, strictly.
 * Always returns an Array with one entry per type, even for a single type; integers come
 * back as BigInt, addresses EIP-55 checksummed, bytes as 0x hex, tuples and arrays as Arrays.
 * Rejected: malformed hex, data too short for the types (including "0x" when a value is
 * expected, which is what a call to an address without code returns), offsets or lengths
 * pointing outside the data, integers outside their width, bools other than 0 and 1,
 * dirty padding on address and bytesN, invalid UTF-8 in strings, and encodings that
 * alias one region into more values than the data has words. Bytes after the last value
 * are ignored, as Solidity's decoder ignores them.
 * @param {string[]|string} types array of type strings, or one comma-separated string
 * @param {string|Uint8Array} data 0x hex or bytes
 * @returns {Array}
 * @throws {CodecError}
 */
export function decodeResult(types, data) {
  return decodeNodes(parseTypes(types), toBytes(data));
}

/**
 * Decode calldata against a function signature: checks the selector, then decodes the
 * arguments with the rules of decodeResult.
 * @param {string} signature "name(type,...)"
 * @param {string|Uint8Array} calldata 0x hex or bytes, selector included
 * @returns {Array} one entry per parameter
 * @throws {CodecError} when the selector does not match or the arguments are malformed
 */
export function decodeCall(signature, calldata) {
  const sig = parseSignature(signature);
  const bytes = toBytes(calldata);
  if (bytes.length < 4) throw new CodecError('calldata is shorter than a selector');
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== sig.hash[i]) {
      throw new CodecError(`calldata selector ${bytesToHex(bytes.subarray(0, 4))} is not ${sig.canonical}`);
    }
  }
  return decodeNodes(sig.inputs, bytes.subarray(4));
}
