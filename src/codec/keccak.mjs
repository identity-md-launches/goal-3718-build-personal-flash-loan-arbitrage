// Keccak-f[1600] sponge in plain JavaScript (BigInt lanes).
// Ethereum's keccak256 is the original Keccak submission (padding byte 0x01), which
// node:crypto does not offer; its "sha3-256" is the NIST variant (padding byte 0x06).
// Both share the permutation, so sha3_256 below exists to let the tests check the
// permutation against node:crypto on arbitrary inputs.

import { CodecError, bytesToHex, toBytes, utf8ToBytes } from './hex.mjs';

const RATE = 136; // bytes, for 256-bit capacity-512 instances
const ROUND_CONSTANTS = [];
const ROTATIONS = new Array(25).fill(0n);

{
  // Round constants from the degree-8 LFSR of the Keccak specification.
  let lfsr = 1;
  for (let round = 0; round < 24; round++) {
    let rc = 0n;
    for (let j = 0; j < 7; j++) {
      lfsr = ((lfsr << 1) ^ ((lfsr >> 7) * 0x71)) & 0xff;
      if (lfsr & 2) rc ^= 1n << ((1n << BigInt(j)) - 1n);
    }
    ROUND_CONSTANTS.push(rc);
  }
  // Rho offsets: triangular numbers along the (x, y) -> (y, 2x + 3y) walk.
  let x = 1;
  let y = 0;
  for (let t = 0; t < 24; t++) {
    ROTATIONS[x + 5 * y] = BigInt((((t + 1) * (t + 2)) / 2) % 64);
    [x, y] = [y, (2 * x + 3 * y) % 5];
  }
}

const MASK64 = 0xffffffffffffffffn;

function rotl(v, n) {
  return ((v << n) | (v >> (64n - n))) & MASK64;
}

function permute(A) {
  const C = new Array(5);
  const B = new Array(25);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    for (let x = 0; x < 5; x++) {
      const d = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1n);
      for (let y = 0; y < 25; y += 5) A[x + y] ^= d;
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        const i = x + 5 * y;
        B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[i], ROTATIONS[i]);
      }
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) {
        A[y + x] = B[y + x] ^ (~B[y + ((x + 1) % 5)] & B[y + ((x + 2) % 5)]);
      }
    }
    A[0] ^= ROUND_CONSTANTS[round];
  }
}

function sponge256(data, padByte) {
  const padded = new Uint8Array((Math.floor(data.length / RATE) + 1) * RATE);
  padded.set(data);
  padded[data.length] ^= padByte;
  padded[padded.length - 1] ^= 0x80;
  const view = new DataView(padded.buffer);
  const A = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += RATE) {
    for (let i = 0; i < RATE / 8; i++) A[i] ^= view.getBigUint64(off + 8 * i, true);
    permute(A);
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) outView.setBigUint64(8 * i, A[i], true);
  return out;
}

/**
 * Keccak-256 (Ethereum's hash, original Keccak padding) of raw bytes, as bytes.
 * @param {Uint8Array|string} data bytes, or a 0x hex byte string that is decoded first
 * @returns {Uint8Array} 32 bytes
 * @throws {CodecError} when `data` is neither a Uint8Array nor well-formed hex
 */
export function keccak256Bytes(data) {
  return sponge256(toBytes(data), 0x01);
}

/**
 * Keccak-256 of raw bytes, as a 0x hex string.
 * A string argument is always read as hex bytes, never as text: hash text with keccak256Utf8.
 * keccak256('0x') is 0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470.
 * @param {Uint8Array|string} data bytes, or a 0x hex byte string
 * @returns {string} 0x + 64 lowercase hex characters
 * @throws {CodecError} when `data` is neither a Uint8Array nor well-formed hex
 */
export function keccak256(data) {
  return bytesToHex(keccak256Bytes(data));
}

/**
 * Keccak-256 of the UTF-8 encoding of a text string, as a 0x hex string.
 * @param {string} text
 * @returns {string} 0x + 64 lowercase hex characters
 * @throws {CodecError} when `text` is not a well-formed string
 */
export function keccak256Utf8(text) {
  return bytesToHex(sponge256(utf8ToBytes(text), 0x01));
}

/**
 * NIST SHA3-256 of raw bytes, as a 0x hex string. Not used by Ethereum; it shares the
 * Keccak permutation with keccak256 and is exported so the permutation can be checked
 * against node:crypto's "sha3-256" on arbitrary inputs.
 * @param {Uint8Array|string} data bytes, or a 0x hex byte string
 * @returns {string} 0x + 64 lowercase hex characters
 * @throws {CodecError} when `data` is neither a Uint8Array nor well-formed hex
 */
export function sha3_256(data) {
  if (data === undefined) throw new CodecError('sha3_256: missing input');
  return bytesToHex(sponge256(toBytes(data), 0x06));
}
