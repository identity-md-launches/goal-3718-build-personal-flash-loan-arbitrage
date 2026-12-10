// Address validation and EIP-55 mixed-case checksums.

import { CodecError, bytesToHex, utf8ToBytes } from './hex.mjs';
import { keccak256Bytes } from './keccak.mjs';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

const CACHE_LIMIT = 4096;
const checksumCache = new Map();

function checksum(lowerBody) {
  let out = checksumCache.get(lowerBody);
  if (out === undefined) {
    out = computeChecksum(lowerBody);
    if (checksumCache.size >= CACHE_LIMIT) checksumCache.clear();
    checksumCache.set(lowerBody, out);
  }
  return out;
}

function computeChecksum(lowerBody) {
  const hash = bytesToHex(keccak256Bytes(utf8ToBytes(lowerBody)));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const c = lowerBody[i];
    out += Number.parseInt(hash[2 + i], 16) >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

/**
 * True when `value` has the shape of an address: "0x" and exactly 40 hex characters.
 * Shape only: letter case, and therefore the checksum, is not examined.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAddress(value) {
  return typeof value === 'string' && ADDRESS_RE.test(value);
}

/**
 * EIP-55 checksummed form of an address, computed from its 20 bytes. The input's own
 * letter case is ignored, so this converts and does not validate: use normalizeAddress
 * for input that may carry a (possibly wrong) checksum.
 * @param {string} address "0x" and 40 hex characters, any case
 * @returns {string}
 * @throws {CodecError} when the shape is wrong
 */
export function toChecksumAddress(address) {
  if (!isAddress(address)) throw new CodecError(`invalid address: ${JSON.stringify(address) ?? typeof address}`);
  return checksum(address.slice(2).toLowerCase());
}

/**
 * True only when `value` is an address written exactly in its EIP-55 checksummed case.
 * All-lowercase and all-uppercase addresses carry no checksum and are false
 * (unless the checksummed form happens to have no letters to case).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isChecksumAddress(value) {
  return isAddress(value) && checksum(value.slice(2).toLowerCase()) === value;
}

/**
 * Validate an address and return its EIP-55 form.
 * Accepted: a correctly checksummed address, or one with no checksum at all
 * (hex letters all lowercase, or all uppercase). Rejected: a wrong shape, and any
 * mixed-case address whose case does not match its EIP-55 checksum (a typo guard).
 * @param {string} address
 * @returns {string} the EIP-55 checksummed address
 * @throws {CodecError}
 */
export function normalizeAddress(address) {
  if (!isAddress(address)) {
    throw new CodecError(`invalid address: ${typeof address === 'string' ? JSON.stringify(address.slice(0, 64)) : typeof address}`);
  }
  const body = address.slice(2);
  const lower = body.toLowerCase();
  const expected = checksum(lower);
  if (address === expected || body === lower || body === body.toUpperCase()) return expected;
  throw new CodecError(`address ${address} fails its EIP-55 checksum (expected ${expected})`);
}
