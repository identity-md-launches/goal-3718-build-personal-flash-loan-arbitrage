// Hex helpers and EIP-55. Checksum vectors: EIP-55's own test list, each re-derived with
// `cast to-check-sum-address <lowercase>` (cast 1.8.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CodecError, isHex, hexToBytes, bytesToHex, toBytes, concatBytes, hexToBigInt, bigIntToHex,
  bigIntToBytes, bytesToBigInt, toBigInt, utf8ToBytes, bytesToUtf8,
  isAddress, isChecksumAddress, toChecksumAddress, normalizeAddress,
} from '../../src/codec/index.mjs';

test('hexToBytes / bytesToHex round-trip and reject malformed hex', () => {
  assert.deepEqual(hexToBytes('0x'), new Uint8Array(0));
  assert.deepEqual(hexToBytes('0x00ffAb10'), Uint8Array.of(0, 255, 171, 16));
  assert.equal(bytesToHex(Uint8Array.of(0, 255, 171, 16)), '0x00ffab10');
  assert.equal(isHex('0xAbCd'), true);
  for (const bad of ['', '00ff', '0x0', '0xabc', '0xgg', '0X00', ' 0x00', '0x00 ', '0x00\n', 0, null, undefined, {}]) {
    assert.equal(isHex(bad), false);
    assert.throws(() => hexToBytes(bad), CodecError);
  }
  assert.throws(() => bytesToHex('0x00'), CodecError);
  assert.throws(() => bytesToHex([1, 2]), CodecError);
  assert.throws(() => toBytes(12), CodecError);
  assert.deepEqual(concatBytes([Uint8Array.of(1), new Uint8Array(0), Uint8Array.of(2, 3)]), Uint8Array.of(1, 2, 3));
  assert.throws(() => concatBytes([Uint8Array.of(1), '0x02']), CodecError);
});

test('integers are BigInt: quantities, bytes and coercion', () => {
  assert.equal(hexToBigInt('0x0'), 0n);
  assert.equal(hexToBigInt('0x2105'), 8453n);
  assert.equal(hexToBigInt('0x1'), 1n); // odd length is fine for a quantity
  assert.equal(hexToBigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'), (1n << 256n) - 1n);
  for (const bad of ['0x', '', '1', '0xg', '-0x1', 1, null]) assert.throws(() => hexToBigInt(bad), CodecError);
  assert.equal(bigIntToHex(0n), '0x0');
  assert.equal(bigIntToHex(8453n), '0x2105');
  assert.throws(() => bigIntToHex(-1n), CodecError);
  assert.throws(() => bigIntToHex(1), CodecError);
  assert.deepEqual(bigIntToBytes(0n), new Uint8Array(0));
  assert.deepEqual(bigIntToBytes(1024n), Uint8Array.of(4, 0));
  assert.deepEqual(bigIntToBytes(1n, 4), Uint8Array.of(0, 0, 0, 1));
  assert.throws(() => bigIntToBytes(256n, 1), CodecError);
  assert.throws(() => bigIntToBytes(-1n), CodecError);
  assert.throws(() => bigIntToBytes(1), CodecError);
  assert.equal(bytesToBigInt(new Uint8Array(0)), 0n);
  assert.equal(bytesToBigInt(Uint8Array.of(4, 0)), 1024n);
  assert.equal(toBigInt(5n), 5n);
  assert.equal(toBigInt(3000), 3000n);
  for (const bad of [1.5, NaN, Infinity, 2 ** 53, '5', '0x5', null, undefined, true]) {
    assert.throws(() => toBigInt(bad), CodecError);
  }
});

test('UTF-8 helpers are strict', () => {
  assert.equal(bytesToHex(utf8ToBytes('héllo')), '0x68c3a96c6c6f');
  assert.equal(bytesToUtf8(hexToBytes('0x68c3a96c6c6f')), 'héllo');
  assert.throws(() => bytesToUtf8(Uint8Array.of(0xff, 0xfe)), CodecError);
  assert.throws(() => utf8ToBytes('\ud800'), CodecError);
  assert.throws(() => utf8ToBytes(5), CodecError);
});

test('EIP-55 checksum', () => {
  const vectors = [
    // cast to-check-sum-address 0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed
    '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
    // cast to-check-sum-address 0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359
    '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
    // cast to-check-sum-address 0xca11bde05977b3631167028862be2a173976ca11  (Multicall3)
    '0xcA11bde05977b3631167028862bE2a173976CA11',
  ];
  for (const a of vectors) {
    assert.equal(toChecksumAddress(a.toLowerCase()), a);
    assert.equal(toChecksumAddress('0x' + a.slice(2).toUpperCase()), a);
    assert.equal(isChecksumAddress(a), true);
    assert.equal(isChecksumAddress(a.toLowerCase()), false);
    assert.equal(normalizeAddress(a), a);
    assert.equal(normalizeAddress(a.toLowerCase()), a);
    assert.equal(normalizeAddress('0x' + a.slice(2).toUpperCase()), a);
  }
});

test('address validation rejects malformed input and wrong checksums', () => {
  // One letter's case flipped in an otherwise valid checksummed address.
  const wrong = '0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  assert.equal(isAddress(wrong), true); // shape only
  assert.equal(isChecksumAddress(wrong), false);
  assert.throws(() => normalizeAddress(wrong), /EIP-55/);
  const malformed = [
    '', '0x', '5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beae',
    '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed00', '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaeg',
    '0X5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', ' 0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed',
    '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed\n', 0, null, undefined, new Uint8Array(20),
  ];
  for (const bad of malformed) {
    assert.equal(isAddress(bad), false);
    assert.equal(isChecksumAddress(bad), false);
    assert.throws(() => normalizeAddress(bad), CodecError);
    assert.throws(() => toChecksumAddress(bad), CodecError);
  }
});
