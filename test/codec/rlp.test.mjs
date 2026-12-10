// RLP: the standard examples from the Ethereum RLP specification
// (https://ethereum.org/en/developers/docs/data-structures-and-encoding/rlp/#examples),
// each re-derived with `cast to-rlp` (cast 1.8.3); the command is beside each vector.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rlpEncode, rlpEncodeHex, rlpDecode, utf8ToBytes, bytesToHex, CodecError } from '../../src/codec/index.mjs';

const LOREM = 'Lorem ipsum dolor sit amet, consectetur adipisicing elit'; // 56 bytes

test('RLP standard examples', () => {
  // "dog":                      cast to-rlp '"0x646f67"'
  assert.equal(rlpEncodeHex(utf8ToBytes('dog')), '0x83646f67');
  assert.equal(rlpEncodeHex('0x646f67'), '0x83646f67');
  // ["cat", "dog"]:             cast to-rlp '["0x636174","0x646f67"]'
  assert.equal(rlpEncodeHex([utf8ToBytes('cat'), utf8ToBytes('dog')]), '0xc88363617483646f67');
  // the empty string:           cast to-rlp '"0x"'
  assert.equal(rlpEncodeHex('0x'), '0x80');
  // the empty list:             cast to-rlp '[]'
  assert.equal(rlpEncodeHex([]), '0xc0');
  // the integer 0 (empty string, same vector as above)
  assert.equal(rlpEncodeHex(0n), '0x80');
  // the byte 0x00:              cast to-rlp '"0x00"'
  assert.equal(rlpEncodeHex('0x00'), '0x00');
  // the integer 15:             cast to-rlp '"0x0f"'
  assert.equal(rlpEncodeHex(15n), '0x0f');
  // the integer 1024:           cast to-rlp '"0x0400"'
  assert.equal(rlpEncodeHex(1024n), '0x820400');
  // [ [], [[]], [ [], [[]] ] ]: cast to-rlp '[[],[[]],[[],[[]]]]'
  assert.equal(rlpEncodeHex([[], [[]], [[], [[]]]]), '0xc7c0c1c0c3c0c1c0');
  // a 56-byte string:           cast to-rlp '"0x4c6f72656d20...656c6974"' (hex of LOREM)
  assert.equal(
    rlpEncodeHex(utf8ToBytes(LOREM)),
    '0xb8384c6f72656d20697073756d20646f6c6f722073697420616d65742c20636f6e7365637465747572206164697069736963696e6720656c6974',
  );
});

test('RLP length forms at their boundaries', () => {
  assert.equal(rlpEncodeHex('0x7f'), '0x7f');
  assert.equal(rlpEncodeHex('0x80'), '0x8180');
  assert.equal(rlpEncode(new Uint8Array(55))[0], 0xb7);
  assert.deepEqual([...rlpEncode(new Uint8Array(56)).subarray(0, 2)], [0xb8, 56]);
  assert.deepEqual([...rlpEncode(new Uint8Array(256)).subarray(0, 3)], [0xb9, 1, 0]);
  const longList = new Array(56).fill('0x01');
  assert.deepEqual([...rlpEncode(longList).subarray(0, 2)], [0xf8, 56]);
  assert.equal(rlpEncodeHex(15), '0x0f'); // safe-integer Number accepted
  assert.equal(rlpEncodeHex((1n << 64n) - 1n), '0x88ffffffffffffffff');
});

test('RLP encode rejects malformed items', () => {
  for (const bad of ['dog', '0x1', -1n, -1, 1.5, 2 ** 53, null, undefined, true, {}, ['0xzz']]) {
    assert.throws(() => rlpEncode(bad), CodecError);
  }
});

test('RLP decode round-trips and is strict', () => {
  const item = [utf8ToBytes('cat'), [], [new Uint8Array(0), utf8ToBytes(LOREM)], Uint8Array.of(0x7f)];
  assert.deepEqual(rlpDecode(rlpEncode(item)), item);
  assert.deepEqual(rlpDecode('0xc7c0c1c0c3c0c1c0'), [[], [[]], [[], [[]]]]);
  assert.equal(bytesToHex(rlpDecode('0x83646f67')), '0x646f67');
  const bad = [
    '0x', // nothing
    '0x83646f', // truncated string
    '0x83646f6700', // trailing byte
    '0x8100', // single byte < 0x80 with a prefix
    '0xb800', // long form for a short length
    '0xb90001' + '00', // length with a leading zero
    '0xc883636174', // truncated list
    '0xc28363', // list payload cuts an item
    '0xbfffffffffffffffff', // absurd length
  ];
  for (const b of bad) assert.throws(() => rlpDecode(b), CodecError, b);
});
