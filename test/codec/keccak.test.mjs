// keccak256 vectors. Expected values come from Foundry's cast 1.8.3 (command beside each)
// and, for the permutation, from node:crypto's sha3-256 computed at test time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { keccak256, keccak256Bytes, keccak256Utf8, sha3_256, bytesToHex, CodecError } from '../../src/codec/index.mjs';

/** Deterministic filler: byte i is (7 i + 3) mod 256. */
function pattern(n) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (7 * i + 3) & 0xff;
  return b;
}

test('keccak256 of the empty string', () => {
  // cast keccak 0x
  const expected = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
  assert.equal(keccak256('0x'), expected);
  assert.equal(keccak256(new Uint8Array(0)), expected);
  assert.equal(keccak256Utf8(''), expected);
  assert.equal(bytesToHex(keccak256Bytes('0x')), expected);
});

test('keccak256 of text', () => {
  // cast keccak "hello"
  assert.equal(keccak256Utf8('hello'), '0x1c8aff950685c2ed4bc3174f3472287b56d9517b9c948127319a09a7a36deac8');
  // cast sig-event "Transfer(address,address,uint256)"
  assert.equal(
    keccak256Utf8('Transfer(address,address,uint256)'),
    '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  );
});

test('keccak256 around the 136-byte rate boundary', () => {
  // cast keccak 0x<hex of pattern(n)>, pattern byte i = (7 i + 3) mod 256
  const vectors = [
    [1, '0x69c322e3248a5dfc29d73c5b0553b0185a35cd5bb6386747517ef7e53b15e287'],
    [135, '0x00ef96af9cf4b24c7f269d922294444a197d0a33638c2e56634c57e892103a8f'],
    [136, '0x742061bcad767ed4c4f5883b1dcb1aad11afdcc140dc469d953759b127b9f9ed'],
    [137, '0xe3371f61e770abf254c34239c3b0099ad90594507415bc81dd0a10b9692bbf2a'],
    [272, '0xac141fd7b0a0ffcd2e967254d508da3ec616596493c36fa304425647d90e6de5'],
    [1000, '0x80cdc8dd52cbb3dbaea8f383209893fa2bb52efbd5aedbb4b26dcfe307fcdc9b'],
  ];
  for (const [n, expected] of vectors) assert.equal(keccak256(pattern(n)), expected, `length ${n}`);
});

test('permutation agrees with node:crypto sha3-256 for every length 0..300', () => {
  // Same sponge and permutation as keccak256; only the padding byte differs (0x06 vs 0x01).
  for (let n = 0; n <= 300; n++) {
    const data = pattern(n);
    assert.equal(sha3_256(data), '0x' + createHash('sha3-256').update(data).digest('hex'), `length ${n}`);
  }
});

test('keccak256 reads strings as hex only and rejects malformed input', () => {
  for (const bad of ['', 'hello', '0x1', '0xzz', 'c5d2', 5, null, undefined, [1, 2]]) {
    assert.throws(() => keccak256(bad), CodecError);
  }
  assert.throws(() => keccak256Utf8(new Uint8Array(1)), CodecError);
});
