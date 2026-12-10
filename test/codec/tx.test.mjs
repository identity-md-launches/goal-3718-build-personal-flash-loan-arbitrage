// Type-2 (EIP-1559) transaction serialization. Used only to size the L1 data fee: nothing here signs.
//
// REAL holds two transactions mined on Base mainnet in block 68533624
// (hash 0x08d265efc27d927c9e44a63017b61fd3921274e8af47d0f20bf05c55daf36fce), captured 2026-12-10:
// fields from eth_getBlockByNumber, raw bytes from eth_getRawTransactionByHash, the same bytes as
//   cast tx <hash> --raw --rpc-url <Base mainnet RPC>
// and `cast keccak <raw>` gives back the transaction hash, which the test also checks with this
// library's own keccak256. Their signatures were made by their senders; they are public chain data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  serializeEip1559, serializeEip1559Hex, PLACEHOLDER_SIGNATURE, rlpDecode, rlpEncodeHex, keccak256, keccak256Utf8,
  hexToBigInt, bytesToHex, bytesToBigInt, encodeCall, CodecError,
} from '../../src/codec/index.mjs';

const REAL = [
  {
    hash: '0xe355861d1cd323013d6d6c4cde396ff4b5779b0f5d2225c2709cf1c8f8e36046',
    chainId: '0x2105',
    nonce: '0x15c07a',
    maxPriorityFeePerGas: '0x23effa0',
    maxFeePerGas: '0x23effa0',
    gas: '0x39df4',
    to: '0x83d55acdc72027ed339d267eebaf9a41e47490d5',
    value: '0x0',
    input: '0x7eb644130000010000000000000000000f293b1b00000000000269af9546c7aa600000000000000000000000000000000000000000000000000281aa20d69f9fc884d6b162635f72627762636632780b0080218021802180218021802180218021',
    accessList: [],
    yParity: '0x1',
    r: '0xc9a73ec69201f0471bef20f9f61188b0a492972953c2f102a35b1a77d4ad1e6b',
    s: '0x4d557cb7f845c0126490008fd8b3215e98343eb622f2126e52da9c5cf1b94aeb',
    raw: '0x02f8d28221058315c07a84023effa084023effa083039df49483d55acdc72027ed339d267eebaf9a41e47490d580b8617eb644130000010000000000000000000f293b1b00000000000269af9546c7aa600000000000000000000000000000000000000000000000000281aa20d69f9fc884d6b162635f72627762636632780b0080218021802180218021802180218021c001a0c9a73ec69201f0471bef20f9f61188b0a492972953c2f102a35b1a77d4ad1e6ba04d557cb7f845c0126490008fd8b3215e98343eb622f2126e52da9c5cf1b94aeb',
    size: 213
  },
  {
    hash: '0x54cf750c1c4795e5eec5b270031246a0ab29adc174107dd98fd4ab6082e09f90',
    chainId: '0x2105',
    nonce: '0x22770',
    maxPriorityFeePerGas: '0xf4240',
    maxFeePerGas: '0xf42400',
    gas: '0x5208',
    to: '0xe01fe6f6890a125ee7cfc462b2a151204e25fd54',
    value: '0x214561dc6ff28',
    input: '0x',
    accessList: [],
    yParity: '0x1',
    r: '0xa718bb28900298663d49f96ce31b3b00a43c30babfcf3542d593219c5e28b641',
    s: '0x1a337b0318338cc2bd5e0fefa5a7264acd00fc4244f735e270142cb073c55a2',
    raw: '0x02f87482210583022770830f424083f4240082520894e01fe6f6890a125ee7cfc462b2a151204e25fd54870214561dc6ff2880c001a0a718bb28900298663d49f96ce31b3b00a43c30babfcf3542d593219c5e28b641a001a337b0318338cc2bd5e0fefa5a7264acd00fc4244f735e270142cb073c55a2',
    size: 119
  }
];

const WETH = '0x4200000000000000000000000000000000000006';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const KEY1 = '0x' + '00'.repeat(31) + '01';
const KEY2 = '0x' + '00'.repeat(31) + '02';

function fromRpc(t) {
  return {
    tx: {
      chainId: hexToBigInt(t.chainId), nonce: hexToBigInt(t.nonce),
      maxPriorityFeePerGas: hexToBigInt(t.maxPriorityFeePerGas), maxFeePerGas: hexToBigInt(t.maxFeePerGas),
      gasLimit: hexToBigInt(t.gas), to: t.to, value: hexToBigInt(t.value), data: t.input, accessList: t.accessList,
    },
    signature: { yParity: hexToBigInt(t.yParity), r: hexToBigInt(t.r), s: hexToBigInt(t.s) },
  };
}

test('type-2 transactions mined on Base serialize to their exact raw bytes', () => {
  assert.equal(REAL.length, 2);
  for (const t of REAL) {
    const { tx, signature } = fromRpc(t);
    assert.equal(tx.chainId, 8453n);
    const bytes = serializeEip1559(tx, signature);
    assert.equal(bytesToHex(bytes), t.raw, t.hash);
    assert.equal(serializeEip1559Hex(tx, signature), t.raw);
    assert.equal(keccak256(bytes), t.hash); // cast keccak <raw>
    assert.equal(bytes.length, t.size);
    // r and s may equally be given as the RPC's hex quantities
    assert.equal(serializeEip1559Hex(tx, { yParity: 1, r: t.r, s: t.s }), t.raw);
  }
});

test('without a signature a full-length placeholder is used', () => {
  const { tx, signature } = fromRpc(REAL[0]);
  const real = serializeEip1559(tx, signature);
  const sized = serializeEip1559(tx);
  // REAL[0] has 32-byte r and s, so the placeholder must give exactly the real size
  assert.equal(sized.length, real.length);
  assert.equal(sized.length, 213);
  assert.notDeepEqual(sized, real);
  assert.equal(sized[0], 0x02);
  const fields = rlpDecode(sized.subarray(1));
  assert.equal(fields.length, 12);
  assert.equal(bytesToHex(fields[9]), '0x01');
  assert.equal(fields[10].length, 32);
  assert.equal(fields[11].length, 32);
  assert.equal(bytesToBigInt(fields[10]), PLACEHOLDER_SIGNATURE.r);
  assert.equal(bytesToBigInt(fields[11]), PLACEHOLDER_SIGNATURE.s);
  assert.deepEqual(serializeEip1559(tx, null), sized);
  assert.deepEqual(serializeEip1559(tx, PLACEHOLDER_SIGNATURE), sized);
  // the placeholder is a constant derived from fixed labels, not from any key
  assert.equal(PLACEHOLDER_SIGNATURE.r, hexToBigInt(keccak256Utf8('flashscan placeholder signature r')));
  assert.equal(PLACEHOLDER_SIGNATURE.s, hexToBigInt(keccak256Utf8('flashscan placeholder signature s')));
  assert.equal(PLACEHOLDER_SIGNATURE.yParity, 1n);
  assert.equal(Object.isFrozen(PLACEHOLDER_SIGNATURE), true);
});

test('access list and placeholder signature: RLP layout cross-checked with cast', () => {
  // A transaction that never existed: a Multicall3 aggregate3 call with a two-entry access list.
  const tx = {
    chainId: 8453n, nonce: 7n, maxPriorityFeePerGas: 1_000_000n, maxFeePerGas: 50_000_000n, gasLimit: 600_000n,
    to: MULTICALL3, value: 0n,
    data: encodeCall('aggregate3((address,bool,bytes)[])', [[[WETH, true, '0x18160ddd'], [USDC, false, '0x313ce567']]]),
    accessList: [{ address: WETH, storageKeys: [KEY1, KEY2] }, { address: USDC, storageKeys: [] }],
  };
  // The twelve fields handed to cast as JSON, integers as minimal big-endian hex, r and s the placeholder's:
  //   cast to-rlp '["0x2105","0x07","0x0f4240","0x02faf080","0x0927c0","<Multicall3>","0x","<calldata>",
  //                 [["<WETH>",["<KEY1>","<KEY2>"]],["<USDC>",[]]],"0x01","<r>","<s>"]'
  // cast checks the RLP of the nested list; the field order is EIP-1559's, which the mined vectors above check.
  const castRlp = '0xf902a582210507830f42408402faf080830927c094ca11bde05977b3631167028862be2a173976ca1180b901c482ad56cb00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000420000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000000418160ddd00000000000000000000000000000000000000000000000000000000000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000004313ce56700000000000000000000000000000000000000000000000000000000f872f859944200000000000000000000000000000000000006f842a00000000000000000000000000000000000000000000000000000000000000001a00000000000000000000000000000000000000000000000000000000000000002d694833589fcd6edb6e08f4c7c32d4f71b54bda02913c001a0da654dc2d63421be30956d3d448c3ade74a0a6ab89f859649437e1e6cb00f299a0fa815183d279a76a3c0cc5068355f403c99744b2abc8b4ba4e4b752cb663ac32';
  const hex = serializeEip1559Hex(tx);
  assert.equal(hex, '0x02' + castRlp.slice(2));
  assert.equal(serializeEip1559(tx).length, 681);
  const fields = rlpDecode('0x' + hex.slice(4));
  assert.equal(bytesToHex(fields[5]), MULTICALL3.toLowerCase());
  assert.equal(fields[8].length, 2);
  assert.equal(bytesToHex(fields[8][0][0]), WETH);
  assert.deepEqual(fields[8][0][1].map(bytesToHex), [KEY1, KEY2]);
  assert.deepEqual(fields[8][1][1], []);
  // Number fields that are safe integers give the same bytes
  assert.equal(serializeEip1559Hex({ ...tx, chainId: 8453, nonce: 7, gasLimit: 600000 }), hex);
});

test('contract creation and defaults', () => {
  const base = { chainId: 8453n, nonce: 0n, maxPriorityFeePerGas: 0n, maxFeePerGas: 0n, gasLimit: 0n };
  const fields = rlpDecode(serializeEip1559(base).subarray(1));
  assert.equal(bytesToHex(fields[0]), '0x2105');
  for (const i of [1, 2, 3, 4, 5, 6, 7]) assert.equal(fields[i].length, 0, `field ${i}`); // zeros, no `to`, no value, no data
  assert.deepEqual(fields[8], []);
  assert.deepEqual(serializeEip1559({ ...base, to: null, value: 0n, data: '0x', accessList: [] }), serializeEip1559(base));
  // zero r and s are legal RLP integers (empty strings); yParity 0 likewise
  assert.equal(
    serializeEip1559Hex(base, { yParity: 0n, r: 0n, s: 0n }),
    '0x02' + rlpEncodeHex(['0x2105', '0x', '0x', '0x', '0x', '0x', '0x', '0x', [], '0x', '0x', '0x']).slice(2),
  );
});

test('malformed transactions and signatures are rejected', () => {
  const ok = { chainId: 8453n, nonce: 1n, maxPriorityFeePerGas: 1n, maxFeePerGas: 2n, gasLimit: 21000n, to: WETH };
  serializeEip1559(ok);
  const show = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? `${x}n` : x));
  const bad = [
    null, undefined, 'tx', {},
    { ...ok, chainId: undefined }, { ...ok, nonce: undefined }, { ...ok, maxFeePerGas: undefined },
    { ...ok, maxPriorityFeePerGas: undefined }, { ...ok, gasLimit: undefined },
    { ...ok, nonce: -1n }, { ...ok, nonce: 1.5 }, { ...ok, nonce: '0x1' }, { ...ok, nonce: 1n << 64n },
    { ...ok, value: -1n }, { ...ok, value: 1n << 256n }, { ...ok, maxFeePerGas: 2 ** 60 },
    { ...ok, to: '0x1234' }, { ...ok, to: '0x' }, { ...ok, to: WETH.slice(2) },
    { ...ok, to: USDC.replace('fCD', 'FCD') }, // wrong EIP-55 case
    { ...ok, data: 'abcd' }, { ...ok, data: '0x1' }, { ...ok, data: 5 },
    { ...ok, accessList: {} }, { ...ok, accessList: [[WETH, []]] }, { ...ok, accessList: [{ address: WETH }] },
    { ...ok, accessList: [{ address: '0x12', storageKeys: [] }] },
    { ...ok, accessList: [{ address: WETH, storageKeys: ['0x01'] }] },
  ];
  for (const tx of bad) assert.throws(() => serializeEip1559(tx), CodecError, show(tx));
  const badSigs = [
    {}, 'sig', { yParity: 2n, r: 1n, s: 1n }, { yParity: 27n, r: 1n, s: 1n }, { r: 1n, s: 1n },
    { yParity: 1n, r: -1n, s: 1n }, { yParity: 1n, r: 1n, s: 1n << 256n }, { yParity: 1n, r: 'ff', s: 1n }, { yParity: 1n, r: 1n },
  ];
  for (const sig of badSigs) assert.throws(() => serializeEip1559(ok, sig), CodecError, show(sig));
});
