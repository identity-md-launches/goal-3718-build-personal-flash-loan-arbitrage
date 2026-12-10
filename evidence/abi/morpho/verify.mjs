// Offline integrity checks for this evidence capture. Node.js 22+, built-ins only.
// These checks do not prove source authenticity, fresh liquidity or profitability.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../../', import.meta.url);
const readJson = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const evidence = readJson('evidence/morpho.json');
const [morpho, weth, owner, recipient] = evidence.entries;
const abi = readJson('evidence/abi/morpho/Morpho.json');
const callbackAbi = readJson('evidence/abi/morpho/IMorphoFlashLoanCallback.json');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = hex => {
  assert.match(hex, /^0x(?:[0-9a-fA-F]{2})*$/);
  return Buffer.from(hex.slice(2), 'hex');
};

// Keccak-256 (Ethereum padding 0x01, not SHA3-256's 0x06).
// Included so EIP-55, selectors and bytecode hashes need no npm dependency.
const mask = (1n << 64n) - 1n;
const rotations = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const rounds = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const rotate = (value, shift) => {
  const n = BigInt(shift);
  return ((value << n) | (value >> (64n - n))) & mask;
};
function keccak(input) {
  const message = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  const padded = Buffer.alloc(Math.ceil((message.length + 1) / 136) * 136);
  message.copy(padded);
  padded[message.length] = 1;
  padded[padded.length - 1] |= 0x80;
  const state = Array(25).fill(0n);
  for (let offset = 0; offset < padded.length; offset += 136) {
    for (let i = 0; i < 17; i++) state[i] ^= padded.readBigUInt64LE(offset + i * 8);
    for (const round of rounds) {
      const columns = Array.from({ length: 5 }, (_, x) => state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20]);
      for (let x = 0; x < 5; x++) {
        const change = columns[(x + 4) % 5] ^ rotate(columns[(x + 1) % 5], 1);
        for (let y = 0; y < 5; y++) state[x + 5 * y] ^= change;
      }
      const moved = Array(25).fill(0n);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) {
        moved[y + 5 * ((2 * x + 3 * y) % 5)] = rotate(state[x + 5 * y], rotations[x + 5 * y]);
      }
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) {
        state[x + 5 * y] = moved[x + 5 * y] ^ ((~moved[(x + 1) % 5 + 5 * y]) & moved[(x + 2) % 5 + 5 * y]);
      }
      state[0] ^= round;
    }
  }
  const result = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) result.writeBigUInt64LE(state[i], i * 8);
  return '0x' + result.toString('hex');
}
function checksum(address) {
  assert.match(address, /^0x[0-9a-fA-F]{40}$/);
  const lower = address.slice(2).toLowerCase();
  const hash = keccak(lower).slice(2);
  return '0x' + Array.from(lower, (char, i) => parseInt(hash[i], 16) >= 8 ? char.toUpperCase() : char).join('');
}
const read = (entry, call) => {
  const result = entry.reads.find(item => item.call === call);
  assert(result, `Missing read: ${call}`);
  return result;
};
const signature = item => `${item.name}(${item.inputs.map(input => input.type).join(',')})`;

test('Keccak uses Ethereum padding and agrees with independent cast-derived values', () => {
  assert.equal(keccak(''), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak('abc'), '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  assert.equal(keccak('owner()').slice(0, 10), '0x8da5cb5b');
  assert.equal(keccak('feeRecipient()').slice(0, 10), '0x46904840');
});

test('snapshot has one finalized Base block and matching canonical header checks', () => {
  assert.equal(evidence.chainId, 8453);
  assert.equal(evidence.capture.chainCheck.result, '0x2105');
  assert.equal(evidence.rpcHost, 'mainnet.base.org');
  assert.equal(evidence.capture.blockSelection, 'finalized');
  assert.equal(evidence.block.number, 68531539);
  assert.equal(evidence.block.hash, '0xeb1542dcf2acb00dd44f659e2c9dbb98e20105cfed3bd891b4e4dece94bb3b07');
  assert.equal(new Date(evidence.block.timestamp * 1000).toISOString(), evidence.capture.blockTimestampUtc);
  assert(Date.parse(evidence.capture.startedAt) <= Date.parse(evidence.capturedAt));
  assert(evidence.block.timestamp * 1000 <= Date.parse(evidence.capturedAt));
  for (const header of ['initialBlockRead', 'confirmedBlockByHash', 'postReadCanonicalCheck']) {
    const value = evidence.capture[header].result;
    assert.equal(Number(BigInt(value.number)), evidence.block.number);
    assert.equal(value.hash, evidence.block.hash);
    assert.equal(Number(BigInt(value.timestamp)), evidence.block.timestamp);
  }
  assert.deepEqual(evidence.capture.rpcErrors, []);
});

test('every contract read is read-only and pinned by the same canonical block hash', () => {
  const allowed = new Set(['owner()', 'feeRecipient()', 'balanceOf(address)', 'decimals()', 'symbol()', 'name()']);
  for (const entry of evidence.entries) {
    assert.equal(entry.address, checksum(entry.address));
    assert(entry.sources.length > 0);
    assert(entry.sources.every(url => /^https:\/\/(docs\.morpho\.org|docs\.base\.org|basescan\.org|github\.com)\//.test(url)));
    for (const item of entry.reads) {
      assert.equal(item.to, checksum(item.to));
      assert(['eth_call', 'eth_getCode'].includes(item.rpcMethod));
      assert.equal(item.rpcParams.length, 2);
      assert.deepEqual(item.rpcParams[1], { blockHash: evidence.block.hash, requireCanonical: true });
      assert(Date.parse(item.observedAt) >= Date.parse(evidence.capture.startedAt));
      assert(Date.parse(item.observedAt) <= Date.parse(evidence.capturedAt));
      if (item.rpcMethod === 'eth_call') {
        assert(allowed.has(item.call));
        assert.equal(item.rpcParams[0].to, item.to);
        const encoded = keccak(item.call).slice(0, 10) + item.args.map(arg => arg.slice(2).toLowerCase().padStart(64, '0')).join('');
        assert.equal(item.rpcParams[0].data, encoded);
      } else {
        assert.equal(item.call, 'eth_getCode');
        assert.deepEqual(item.args, item.rpcParams);
        assert.equal(item.rpcParams[0], item.to);
      }
    }
  }
});

test('raw ABI words reproduce WETH liquidity, decimals, owner and the observed unset recipient', () => {
  const liquidity = read(morpho, 'balanceOf(address)');
  assert.equal(liquidity.to, weth.address);
  assert.deepEqual(liquidity.args, [morpho.address]);
  assert.equal(liquidity.result, BigInt(liquidity.rawResult).toString());
  assert.equal(morpho.flashLiquidityWei, liquidity.result);
  assert(BigInt(morpho.flashLiquidityWei) > 0n);
  assert.equal(morpho.flashLiquidityToken, weth.address);
  assert.deepEqual(read(weth, 'balanceOf(address)'), liquidity);
  assert.equal(weth.decimals, Number(BigInt(read(weth, 'decimals()').rawResult)));
  assert.equal(weth.decimals, 18);
  for (const [field, entry] of [['owner', owner], ['feeRecipient', recipient]]) {
    const value = read(morpho, `${field}()`);
    assert.match(value.rawResult, /^0x0{24}[0-9a-fA-F]{40}$/);
    assert.equal(value.result, checksum('0x' + value.rawResult.slice(-40)));
    assert.equal(entry.address, value.result);
    assert.equal(morpho[field], value.result);
  }
  assert.equal(read(morpho, 'feeRecipient()').rawResult, '0x' + '0'.repeat(64));
  assert.match(recipient.notes.join(' '), /actual decoded/);
  for (const [call, expected] of [['name()', 'Wrapped Ether'], ['symbol()', 'WETH']]) {
    const value = read(weth, call);
    const encoded = bytes(value.rawResult);
    assert.equal(BigInt('0x' + encoded.subarray(0, 32).toString('hex')), 32n);
    const length = Number(BigInt('0x' + encoded.subarray(32, 64).toString('hex')));
    assert.equal(encoded.subarray(64, 64 + length).toString('utf8'), expected);
    assert.equal(value.result, expected);
  }
});

test('runtime sizes, SHA-256 and Ethereum code hashes agree with captured bytes', () => {
  for (const entry of [morpho, weth]) {
    const code = bytes(read(entry, 'eth_getCode').result);
    assert(code.length > 0);
    assert.equal(code.length, entry.codeSizeBytes);
    assert.equal(sha256(code), entry.codeSha256);
    assert.equal(keccak(code), entry.codeKeccak256);
  }
  assert.equal(morpho.codeSizeBytes, 15623);
  assert.equal(morpho.verifiedSource.explorerDeployedBytecodeMatchesPinnedRuntime, true);
  assert.equal(morpho.codeSha256, morpho.verifiedSource.explorerDeployedBytecodeSha256);
});

test('WETH metadata mismatch is preserved instead of silently claiming exact verification', () => {
  const code = bytes(read(weth, 'eth_getCode').result);
  const comparison = weth.explorerBytecodeComparison;
  const length = code.readUInt16BE(code.length - 2) + 2;
  assert.equal(length, comparison.metadataSizeBytesIncludingLengthTrailer);
  const executable = code.subarray(0, -length);
  assert.equal(executable.length, comparison.executableSizeBytes);
  assert.equal(sha256(executable), comparison.executableSha256);
  assert.equal('0x' + code.subarray(-length).toString('hex'), comparison.onchainMetadataHex);
  const explorerCode = Buffer.concat([executable, bytes(comparison.explorerMetadataHex)]);
  assert.equal(sha256(explorerCode), comparison.explorerBytecodeSha256);
  assert.notDeepEqual(code, explorerCode);
  const different = [];
  for (let i = 0; i < code.length; i++) if (code[i] !== explorerCode[i]) different.push(i);
  assert.deepEqual(different, Array.from({ length: 32 }, (_, i) => 1998 + i));
  assert.equal(comparison.fullBytecodeMatches, false);
  assert.equal(comparison.executableBytecodeMatches, true);
  assert(evidence.missing.some(item => item.item.includes('WETH') && item.why.includes('Swarm')));
});

test('only requested ABI functions/event are included, with correct selectors and indexing', () => {
  assert.equal(abi.length, 2);
  assert.equal(callbackAbi.length, 1);
  const flash = abi.find(item => item.type === 'function');
  const event = abi.find(item => item.type === 'event');
  const callback = callbackAbi[0];
  assert.equal(signature(flash), morpho.flashLoan.signature);
  assert.equal(signature(callback), morpho.callback.signature);
  assert.equal(signature(event), morpho.flashLoanEvent.signature);
  for (const [item, recorded] of [[flash, morpho.flashLoan], [callback, morpho.callback]]) {
    assert.equal(item.stateMutability, 'nonpayable');
    assert.deepEqual(item.outputs, []);
    assert.equal(keccak(signature(item)).slice(0, 10), recorded.selector);
  }
  assert.equal(event.anonymous, false);
  assert.deepEqual(event.inputs.map(input => input.indexed), [true, true, false]);
  assert.deepEqual(event.inputs.map(input => input.name), ['caller', 'token', 'assets']);
  assert.equal(keccak(signature(event)), morpho.flashLoanEvent.topic0);
  for (const file of evidence.abiFiles) {
    assert.equal(sha256(readFileSync(new URL(file.path, root))), file.sha256);
    assert.equal(file.sourceUrl, morpho.verifiedSourceUrl);
  }
});

test('complete source excerpt supports principal-only repayment and unconditional callback', () => {
  const source = evidence.sourceEvidence;
  for (const quote of Object.values(source)) {
    assert.equal(quote.endLine - quote.startLine + 1, quote.quote.split('\n').length);
    assert.equal(quote.url, morpho.verifiedSourceUrl);
    assert.match(quote.verifiedFileSha256, /^[0-9a-f]{64}$/);
    assert(quote.githubUrl.includes(morpho.deploymentSource.sourceTagCommit));
    assert.equal(quote.githubExcerptMatchesVerified, true);
  }
  const lines = source.flashLoan.quote.split('\n').map(line => line.trim()).filter(Boolean);
  assert.deepEqual(lines, [
    'function flashLoan(address token, uint256 assets, bytes calldata data) external {',
    'require(assets != 0, ErrorsLib.ZERO_ASSETS);',
    'emit EventsLib.FlashLoan(msg.sender, token, assets);',
    'IERC20(token).safeTransfer(msg.sender, assets);',
    'IMorphoFlashLoanCallback(msg.sender).onMorphoFlashLoan(assets, data);',
    'IERC20(token).safeTransferFrom(msg.sender, address(this), assets);',
    '}',
  ]);
  assert.match(source.flashLoanInterface.quote, /`flashFee` is zero/);
  assert.match(source.flashLoanInterface.quote, /`maxFlashLoan` is the token's balance of this contract/);
  assert.match(source.callback.quote, /function onMorphoFlashLoan\(uint256 assets, bytes calldata data\) external;/);
  assert.match(source.callback.quote, /only if data is not empty/);
  assert.match(source.repaymentTransfer.quote, /IERC20Internal\.transferFrom, \(from, to, value\)/);
  assert.equal(morpho.flashFeeWei, '0');
  assert.equal(morpho.flashFeeBps, 0);
  assert.equal(morpho.callback.invokedWithEmptyData, true);
  assert.equal(morpho.repayment.spender, morpho.address);
  assert(evidence.missing.some(item => item.status === 'source-discrepancy' && item.why.includes('unconditionally')));
});
