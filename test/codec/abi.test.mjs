// ABI encoder/decoder vectors.
// Expected hex comes from Foundry's cast 1.8.3 (the exact command is beside each vector), except
// the Multicall3 return under "captured from Base", which is real chain data.
// Addresses are Base mainnet (chainId 8453) contracts: WETH is the OP-stack predeploy, USDC is
// native USDC, and Multicall3 answered the captured eth_call below at that address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selector, eventTopic, canonicalSignature, encodeCall, encodeParameters, decodeResult, decodeCall, CodecError,
} from '../../src/codec/index.mjs';

const WETH = '0x4200000000000000000000000000000000000006';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WORD = (hex) => hex.padStart(64, '0');

test('selectors', () => {
  // cast sig "transfer(address,uint256)"
  assert.equal(selector('transfer(address,uint256)'), '0xa9059cbb');
  // cast sig "aggregate3((address,bool,bytes)[])"
  assert.equal(selector('aggregate3((address,bool,bytes)[])'), '0x82ad56cb');
  // cast sig "quoteExactInputSingle((address,address,uint256,uint24,uint160))"   (tuple with a uint24 fee)
  assert.equal(selector('quoteExactInputSingle((address,address,uint256,uint24,uint160))'), '0xc6a5026a');
  // cast sig "quoteExactInputSingle((address,address,uint256,int24,uint160))"    (tuple with an int24 tick spacing)
  assert.equal(selector('quoteExactInputSingle((address,address,uint256,int24,uint160))'), '0x9e7defe6');
  // cast sig "flashLoan(address,uint256,bytes)"
  assert.equal(selector('flashLoan(address,uint256,bytes)'), '0xe0232b42');
  // cast sig "totalSupply()" / cast sig "decimals()" / cast sig "symbol()"
  assert.equal(selector('totalSupply()'), '0x18160ddd');
  assert.equal(selector('decimals()'), '0x313ce567');
  assert.equal(selector('symbol()'), '0x95d89b41');
  // cast sig-event "Transfer(address,address,uint256)"
  assert.equal(eventTopic('Transfer(address,address,uint256)'), '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
});

test('signatures are canonicalized before hashing', () => {
  assert.equal(canonicalSignature('transfer(address,uint)'), 'transfer(address,uint256)');
  assert.equal(selector('transfer(address,uint)'), selector('transfer(address,uint256)'));
  assert.equal(canonicalSignature('f(tuple(uint,int)[2],tuple(bytes)[])'), 'f((uint256,int256)[2],(bytes)[])');
  assert.equal(selector('aggregate3(tuple(address,bool,bytes)[])'), selector('aggregate3((address,bool,bytes)[])'));
});

test('malformed signatures and types are rejected', () => {
  const badSignatures = [
    '', 'transfer', 'transfer(address,uint256', 'transfer(address,uint256))', 'transfer(address to,uint256 amount)',
    'transfer (address)', ' transfer(address)', 'transfer(address) ', '(address)', '1f(address)', 'f(address)(uint256)',
    'f(address,)', 'f(,address)', 'f(address,,bool)', 'f(uint7)', 'f(uint257)', 'f(uint0)', 'f(uint08)', 'f(int512)',
    'f(bytes0)', 'f(bytes33)', 'f(uint256[0])', 'f(uint256[01])', 'f(uint256[-1])', 'f(uint256[)', 'f(uint256])',
    'f(())', 'f(tuple)', 'f(foo)', 'f(Address)', 'f(address payable)', 'f((uint256)', 'f(uint256[99999999])',
    'f(' + '('.repeat(40) + 'bool' + ')'.repeat(40) + ')',
  ];
  for (const s of badSignatures) {
    assert.throws(() => selector(s), CodecError, s);
    assert.throws(() => encodeCall(s, []), CodecError, s);
  }
  for (const s of [5, null, undefined, {}]) assert.throws(() => selector(s), CodecError);
  for (const t of ['uint7', 'bytes33', '', 'uint256 ', 'uint256,', 5, null]) {
    assert.throws(() => encodeParameters([t], [1n]), CodecError, String(t));
  }
  assert.throws(() => decodeResult('uint256,', '0x'), CodecError);
  assert.throws(() => decodeResult({}, '0x'), CodecError);
});

test('ERC-20 transfer call', () => {
  // cast calldata "transfer(address,uint256)" 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 1000000000000000000
  const expected = '0xa9059cbb000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000de0b6b3a7640000';
  assert.equal(encodeCall('transfer(address,uint256)', [USDC, 10n ** 18n]), expected);
  assert.equal(encodeCall('transfer(address,uint256)', [USDC.toLowerCase(), 10n ** 18n]), expected);
  assert.deepEqual(decodeCall('transfer(address,uint256)', expected), [USDC, 10n ** 18n]);
  assert.equal(encodeCall('totalSupply()'), selector('totalSupply()'));
  assert.deepEqual(decodeCall('totalSupply()', selector('totalSupply()')), []);
});

test('Multicall3 aggregate3 call (array of dynamic tuples)', () => {
  // cast calldata "aggregate3((address,bool,bytes)[])" \
  //   "[(0x4200000000000000000000000000000000000006,true,0x18160ddd),(0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913,false,0x313ce567)]"
  const expected = '0x82ad56cb00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000420000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000000418160ddd00000000000000000000000000000000000000000000000000000000000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000004313ce56700000000000000000000000000000000000000000000000000000000';
  const calls = [[WETH, true, '0x18160ddd'], [USDC, false, '0x313ce567']];
  assert.equal(encodeCall('aggregate3((address,bool,bytes)[])', [calls]), expected);
  assert.equal(encodeCall('aggregate3((address,bool,bytes)[])', [[[WETH, true, Uint8Array.of(0x18, 0x16, 0x0d, 0xdd)], calls[1]]]), expected);
  assert.deepEqual(decodeCall('aggregate3((address,bool,bytes)[])', expected), [calls]);
});

test('Multicall3 aggregate3 call and return, captured from Base', () => {
  // Call: decimals() on WETH and USDC, then symbol() on USDC and WETH.
  //   cast calldata "aggregate3((address,bool,bytes)[])" \
  //     "[(WETH,false,0x313ce567),(USDC,false,0x313ce567),(USDC,false,0x95d89b41),(WETH,true,0x95d89b41)]"
  // Return: read from Base mainnet on 2026-12-10, pinned to block 68533624
  // (hash 0x08d265efc27d927c9e44a63017b61fd3921274e8af47d0f20bf05c55daf36fce):
  //   cast call 0xcA11bde05977b3631167028862bE2a173976CA11 <calldata> --block 68533624 --rpc-url <Base mainnet RPC>
  // `cast decode-abi "f()((bool,bytes)[])" <return>` shows the same four (true, bytes) entries.
  const calldata = '0x82ad56cb000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000001c000000000000000000000000000000000000000000000000000000000000002600000000000000000000000004200000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000004313ce56700000000000000000000000000000000000000000000000000000000000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000004313ce56700000000000000000000000000000000000000000000000000000000000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda0291300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000000495d89b4100000000000000000000000000000000000000000000000000000000000000000000000000000000420000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000000495d89b4100000000000000000000000000000000000000000000000000000000';
  const returned = '0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000180000000000000000000000000000000000000000000000000000000000000024000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000120000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000045553444300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000045745544800000000000000000000000000000000000000000000000000000000';
  assert.equal(
    encodeCall('aggregate3((address,bool,bytes)[])', [[
      [WETH, false, selector('decimals()')], [USDC, false, selector('decimals()')],
      [USDC, false, selector('symbol()')], [WETH, true, selector('symbol()')],
    ]]),
    calldata,
  );
  const [results] = decodeResult(['(bool,bytes)[]'], returned);
  assert.equal(results.length, 4);
  for (const [success] of results) assert.equal(success, true);
  assert.deepEqual(decodeResult(['uint8'], results[0][1]), [18n]); // WETH decimals
  assert.deepEqual(decodeResult(['uint8'], results[1][1]), [6n]); // USDC decimals
  assert.deepEqual(decodeResult(['string'], results[2][1]), ['USDC']);
  assert.deepEqual(decodeResult(['string'], results[3][1]), ['WETH']);
  // and the decoded value re-encodes to the very bytes the chain returned
  assert.equal(encodeParameters(['(bool,bytes)[]'], [results]), returned);
});

test('tuple parameter, with uint24 and with int24 in the same position', () => {
  // cast calldata "quoteExactInputSingle((address,address,uint256,uint24,uint160))" "(WETH,USDC,1000000000000000000,500,0)"
  const withUint24 = '0xc6a5026a0000000000000000000000004200000000000000000000000000000000000006000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000de0b6b3a764000000000000000000000000000000000000000000000000000000000000000001f40000000000000000000000000000000000000000000000000000000000000000';
  // cast calldata "quoteExactInputSingle((address,address,uint256,int24,uint160))" "(WETH,USDC,1000000000000000000,100,0)"
  const withInt24 = '0x9e7defe60000000000000000000000004200000000000000000000000000000000000006000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000de0b6b3a764000000000000000000000000000000000000000000000000000000000000000000640000000000000000000000000000000000000000000000000000000000000000';
  assert.equal(encodeCall('quoteExactInputSingle((address,address,uint256,uint24,uint160))', [[WETH, USDC, 10n ** 18n, 500n, 0n]]), withUint24);
  assert.equal(encodeCall('quoteExactInputSingle((address,address,uint256,int24,uint160))', [[WETH, USDC, 10n ** 18n, 100n, 0n]]), withInt24);
  // small fields may be written as safe-integer Numbers; the bytes are the same
  assert.equal(encodeCall('quoteExactInputSingle((address,address,uint256,uint24,uint160))', [[WETH, USDC, 10n ** 18n, 500, 0]]), withUint24);
  assert.notEqual(withUint24.slice(0, 10), withInt24.slice(0, 10));
  assert.deepEqual(decodeCall('quoteExactInputSingle((address,address,uint256,int24,uint160))', withInt24), [[WETH, USDC, 10n ** 18n, 100n, 0n]]);
  // a tuple must be given as an Array with every component
  assert.throws(() => encodeCall('quoteExactInputSingle((address,address,uint256,uint24,uint160))', [[WETH, USDC, 10n ** 18n, 500n]]), CodecError);
  assert.throws(() => encodeCall('quoteExactInputSingle((address,address,uint256,uint24,uint160))', [{ tokenIn: WETH }]), CodecError);
  assert.throws(() => encodeCall('quoteExactInputSingle((address,address,uint256,uint24,uint160))', [WETH, USDC, 10n ** 18n, 500n, 0n]), CodecError);
});

test('negative int24', () => {
  // cast abi-encode "f(int24)" -- -887272
  const negative = '0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffff27618';
  assert.equal(encodeParameters(['int24'], [-887272n]), negative);
  assert.equal(encodeParameters(['int24'], [-887272]), negative);
  assert.deepEqual(decodeResult(['int24'], negative), [-887272n]);
  // cast abi-encode "f(int24)" -- -1
  assert.equal(encodeParameters(['int24'], [-1n]), '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');
  assert.deepEqual(decodeResult(['int24'], '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'), [-1n]);
  // cast abi-encode "f(int24,int256,int8)" -- -8388608 -1 -128      (int24 and int8 minimums, and -1)
  const mins = '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffff800000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff80';
  assert.equal(encodeParameters(['int24', 'int256', 'int8'], [-8388608n, -1n, -128n]), mins);
  assert.deepEqual(decodeResult('int24,int256,int8', mins), [-8388608n, -1n, -128n]);
  // cast abi-encode "f(uint160,int24,uint16,uint16,uint16,bool)" -- 1461446703485210103287273052203988822378723970341 -201234 12 100 100 true
  // (a negative int24 between other static fields; the values are arbitrary, not read from a pool)
  const mixed = '0x000000000000000000000000fffd8963efd1fc6a506488495d951d5263988d25fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffcedee000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000006400000000000000000000000000000000000000000000000000000000000000640000000000000000000000000000000000000000000000000000000000000001';
  const values = [1461446703485210103287273052203988822378723970341n, -201234n, 12n, 100n, 100n, true];
  assert.equal(encodeParameters(['uint160', 'int24', 'uint16', 'uint16', 'uint16', 'bool'], values), mixed);
  assert.deepEqual(decodeResult(['uint160', 'int24', 'uint16', 'uint16', 'uint16', 'bool'], mixed), values);
  for (const v of decodeResult(['uint160', 'int24', 'uint16'], mixed)) assert.equal(typeof v, 'bigint');
});

test('nested dynamic types: string, bytes, uint256[][], (uint8,string)[2], bytes4, bool', () => {
  // cast abi-encode "f(string,bytes,uint256[][],(uint8,string)[2],bytes4,bool)" "héllo wörld" 0xdeadbeef01 "[[1,2],[],[3]]" \
  //   "[(7,a),(255,this string is definitely longer than thirty-two bytes long)]" 0x12345678 true
  const expected = '0x00000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000000028012345678000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000d68c3a96c6c6f2077c3b6726c64000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000005deadbeef010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000003000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000003000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000000700000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000001610000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000ff0000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000003b7468697320737472696e6720697320646566696e6974656c79206c6f6e676572207468616e207468697274792d74776f206279746573206c6f6e670000000000';
  const types = ['string', 'bytes', 'uint256[][]', '(uint8,string)[2]', 'bytes4', 'bool'];
  const values = [
    'héllo wörld', '0xdeadbeef01', [[1n, 2n], [], [3n]],
    [[7n, 'a'], [255n, 'this string is definitely longer than thirty-two bytes long']], '0x12345678', true,
  ];
  assert.equal(encodeParameters(types, values), expected);
  assert.equal(encodeParameters(types.join(','), values), expected);
  assert.deepEqual(decodeResult(types, expected), values);
});

test('nested tuple with an array of tuples, and a static fixed array', () => {
  // cast abi-encode "f((uint256,(address,bytes32)[],string),uint8[3])" \
  //   "(5,[(0x4200000000000000000000000000000000000006,0x00000000000000000000000000000000000000000000000000000000000000aa)],x)" "[1,2,3]"
  const expected = '0x00000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000000000005000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000001000000000000000000000000420000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000aa00000000000000000000000000000000000000000000000000000000000000017800000000000000000000000000000000000000000000000000000000000000';
  const types = ['(uint256,(address,bytes32)[],string)', 'uint8[3]'];
  const values = [[5n, [[WETH, '0x' + WORD('aa')]], 'x'], [1n, 2n, 3n]];
  assert.equal(encodeParameters(types, values), expected);
  assert.deepEqual(decodeResult(types, expected), values);
});

test('encoder rejects values that do not fit their type', () => {
  const bad = [
    ['uint8', 256n], ['uint8', -1n], ['uint256', 1n << 256n], ['uint256', 1.5], ['uint256', 2 ** 53], ['uint256', '1'],
    ['uint256', '0x01'], ['uint256', null], ['uint256', undefined], ['uint256', NaN], ['uint256', true],
    ['int24', 8388608n], ['int24', -8388609n], ['int8', 128n], ['int256', 1n << 255n],
    ['address', '0x1234'], ['address', WETH.slice(2)], ['address', 0n], ['address', null],
    ['address', USDC.replace('fCD', 'FCD')], // wrong EIP-55 case
    ['bool', 1], ['bool', 1n], ['bool', 'true'], ['bool', null],
    ['bytes4', '0x123456'], ['bytes4', '0x1234567890'], ['bytes4', '0x1234567'], ['bytes4', 'abcd'], ['bytes4', 5],
    ['bytes', 'hello'], ['bytes', '0x1'], ['bytes', null], ['string', 5], ['string', new Uint8Array(1)], ['string', '\ud800'],
    ['uint256[]', 5n], ['uint256[]', [1n, 'x']], ['uint256[2]', [1n]], ['uint256[2]', [1n, 2n, 3n]],
    ['(uint256,bool)', [1n]], ['(uint256,bool)', [1n, true, 2n]], ['(uint256,bool)', { 0: 1n, 1: true }],
  ];
  for (const [type, value] of bad) {
    assert.throws(() => encodeParameters([type], [value]), CodecError, `${type} <- ${String(value)}`);
  }
  assert.throws(() => encodeParameters(['uint256', 'bool'], [1n]), CodecError);
  assert.throws(() => encodeParameters(['uint256'], [1n, 2n]), CodecError);
  assert.throws(() => encodeParameters(['uint256'], 1n), CodecError);
  assert.throws(() => encodeCall('transfer(address,uint256)', [USDC]), CodecError);
});

test('decoder rejects malformed data', () => {
  const one = '0x' + WORD('1');
  assert.deepEqual(decodeResult(['uint256'], one), [1n]);
  assert.deepEqual(decodeResult([], '0x'), []);
  assert.deepEqual(decodeResult(['uint256'], one + 'ffff'), [1n]); // bytes after the last value are ignored
  const bad = [
    [['uint256'], '0x'], // a call to an address without code returns nothing
    [['uint256'], one.slice(0, -2)], // 31 bytes
    [['uint256', 'uint256'], one],
    [['uint256'], '0x1'], [['uint256'], 'ff'], [['uint256'], null], [['uint256'], 5],
    [['bool'], '0x' + WORD('2')],
    [['uint8'], '0x' + WORD('100')],
    [['uint160'], '0x' + WORD('1' + '0'.repeat(40))],
    [['int24'], '0x' + WORD('800000')], // +8388608 does not fit
    [['int24'], '0x' + 'f'.repeat(58) + '7fffff'], // below the minimum
    [['int24'], '0x' + '0'.repeat(56) + 'ffffffff'], // not sign-extended to the word
    [['address'], '0x' + WORD('1' + WETH.slice(2))], // dirty upper bytes
    [['bytes4'], '0x12345678' + '0'.repeat(54) + '01'], // dirty padding
    [['bytes'], '0x' + WORD('40')], // offset past the data
    [['bytes'], '0x' + WORD('20') + WORD('21') + WORD('0')], // length past the data
    [['bytes'], '0x' + 'f'.repeat(64) + WORD('0')], // absurd offset
    [['string'], '0x' + WORD('20') + WORD('1') + 'ff' + '0'.repeat(62)], // invalid UTF-8
    [['uint256[]'], '0x' + WORD('20') + WORD('2') + WORD('7')], // two elements claimed, one present
    [['uint256[]'], '0x' + WORD('20') + 'f'.repeat(64)], // absurd length
    [['uint256[3]'], '0x' + WORD('1') + WORD('2')],
    [['(uint256,bytes)'], '0x' + WORD('20') + WORD('5') + WORD('80')],
  ];
  for (const [types, data] of bad) {
    assert.throws(() => decodeResult(types, data), CodecError, `${types} <- ${String(data).slice(0, 80)}`);
  }
  assert.throws(() => decodeCall('transfer(address,uint256)', '0xa9059c'), CodecError);
  assert.throws(() => decodeCall('transfer(address,uint256)', '0x095ea7b3' + WORD(USDC.slice(2).toLowerCase()) + WORD('1')), /selector/);
});

test('decoder refuses aliased offsets that expand beyond the data (ABI bomb)', () => {
  // uint256[][] whose 3 inner offsets all point at the same 2-element array: 8 words claiming 10 values.
  const aliased = '0x' + WORD('20') + WORD('3') + WORD('60') + WORD('60') + WORD('60') + WORD('2') + WORD('7') + WORD('8');
  assert.throws(() => decodeResult(['uint256[][]'], aliased), /reuses/);
  // the honest encoding of the same shape decodes
  const honest = encodeParameters(['uint256[][]'], [[[7n, 8n], [7n, 8n], [7n, 8n]]]);
  assert.deepEqual(decodeResult(['uint256[][]'], honest), [[[7n, 8n], [7n, 8n], [7n, 8n]]]);
});

test('round-trip at the edges of each width', () => {
  const cases = [
    [['uint8', 'uint24', 'uint160', 'uint256'], [255n, (1n << 24n) - 1n, (1n << 160n) - 1n, (1n << 256n) - 1n]],
    [['int8', 'int24', 'int256', 'int256'], [127n, 8388607n, (1n << 255n) - 1n, -(1n << 255n)]],
    [['bytes32', 'bytes1', 'bytes', 'string'], ['0x' + 'ab'.repeat(32), '0xff', '0x', '']],
    [['bytes', 'bytes'], ['0x' + '11'.repeat(32), '0x' + '22'.repeat(33)]],
    [['(bool,(bool,(string,uint256[])))[]', 'address[2][]'], [[[true, [false, ['x', [1n, 2n]]]]], [[WETH, USDC], [USDC, WETH]]]],
    [['string[2]', 'uint256[2][2]'], [['a', 'b'], [[1n, 2n], [3n, 4n]]]],
  ];
  for (const [types, values] of cases) {
    assert.deepEqual(decodeResult(types, encodeParameters(types, values)), values, types.join(','));
  }
});
