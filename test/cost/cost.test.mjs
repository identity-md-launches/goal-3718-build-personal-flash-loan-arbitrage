import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decodeCall, selector, serializeEip1559 } from '../../src/codec/index.mjs';
import { estimateCost, serializeUnsignedTx } from '../../src/cost.mjs';
import { ReorgError, StaleError } from '../../src/rpc/client.mjs';

const readJson = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const chain = readJson('../../evidence/chain.json');
const oracleAbi = readJson('../../evidence/abi/opstack/GasPriceOracle.json');
const config = readJson('../../config/config.example.json');
const { gasSafetyMarginBps, l1FeeSafetyMarginBps } = config;
const oracle = chain.fees.predeploys.GasPriceOracle.toLowerCase();
const word = (value) => '0x' + value.toString(16).padStart(64, '0');
const l1Method = 'getL1FeeUpperBound(uint256)';
const operatorMethod = 'getOperatorFee(uint256)';

// Synthetic executor envelope and fee responses for an offline arithmetic test.
const to = '0x' + '89'.repeat(20);
const shortData = '0x12345678';
const longData = shortData + 'abcd'.repeat(30);
const tail = '82210580020c830493e094' + to.slice(2) + '80';
const shortBytes = '0x02e6' + tail + '84' + shortData.slice(2) + 'c0';
const longBytes = '0x02f863' + tail + 'b840' + longData.slice(2) + 'c0';

function inputs(overrides = {}) {
  const snapshot = { ...chain.block, baseFeePerGas: 10n };
  return {
    settings: { ...config, priorityFee: { mode: 'fixed', wei: 2n } },
    snapshot,
    registry: { chainId: chain.chainId, feeOracle: { address: oracle } },
    loanFeeWei: 0n,
    gas: { gasUsed: 200_001n, source: 'forkTransaction', sourceBlockHash: snapshot.hash },
    tx: {
      to, nonce: 0n, gasLimit: 300_000n, maxFeePerGas: 12n,
      maxPriorityFeePerGas: 2n, value: 0n, data: shortData,
    },
    ...overrides,
  };
}

test('serialize the exact unsigned Base envelope for short and long calldata', () => {
  const { tx } = inputs();
  assert.equal(serializeUnsignedTx(tx), shortBytes);
  assert.equal(serializeUnsignedTx({ ...tx, data: longData }), longBytes);
  assert.throws(() => serializeUnsignedTx({ ...tx, nonce: 1n << 64n }), /nonce/);
  assert.throws(() => serializeUnsignedTx({ ...tx, data: 4n }), /data/);
});

for (const [data, size, signedSize, l1Fee, paddedL1, total] of [
  [shortData, 40, 108, 101n, 127n, 26_880_358n],
  [longData, 102, 169, 103n, 129n, 26_880_360n],
]) {
  test(`costs the ${size}-byte unsigned transaction with both markups and a nonzero operator fee`, async () => {
    const args = inputs();
    args.tx.data = data;
    const calls = [];
    args.ethCall = async (call) => {
      assert.equal(call.to, oracle);
      calls.push(call.data);
      if (calls.length === 1) {
        assert.deepEqual(decodeCall(l1Method, call.data), [BigInt(size)]);
        return word(l1Fee);
      }
      assert.deepEqual(decodeCall(operatorMethod, call.data), [240_002n]);
      return word(24_000_207n);
    };
    const cost = await estimateCost(args);
    assert.equal(serializeEip1559({ ...args.tx, chainId: 8453n }).length, signedSize);
    assert.equal(calls.length, 2);
    assert.deepEqual(cost, {
      loanFeeWei: 0n,
      gasUsed: 200_001n, gasSource: 'forkTransaction', gasSourceBlockHash: args.snapshot.hash,
      gasWithMargin: 240_002n, baseFeePerGasWei: 10n,
      configuredPriorityFeePerGasWei: 2n, priorityFeePerGasWei: 2n,
      calldataGasFloor: 21_000n + 40n * BigInt((data.length - 2) / 2),
      l2BaseFeeWei: 2_400_020n, l2PriorityFeeWei: 480_004n,
      l1FeeWei: l1Fee, l1FeeWithMarginWei: paddedL1, operatorFeeWei: 24_000_207n,
      txEnvelope: args.tx, serializedTxBytes: size,
      l1FeeMethod: l1Method, l1FeeInputBytes: size, l1FeeOracleSignatureBytes: 68,
      l1FeeSignedSizeBoundBytes: size + 68, operatorFeeMethod: operatorMethod,
      gasSafetyMarginBps, l1FeeSafetyMarginBps,
      totalCostWei: total, incomplete: false, missing: [],
    });
  });
}

test('fee methods match the captured ABI', () => {
  for (const [name, type] of [['getL1FeeUpperBound', 'uint256'], ['getOperatorFee', 'uint256']]) {
    const method = oracleAbi.find((entry) => entry.type === 'function' && entry.name === name);
    assert.deepEqual(method.inputs.map((arg) => arg.type), [type]);
    assert.deepEqual(method.outputs.map((arg) => arg.type), ['uint256']);
  }
});

test('price the captured 600-byte input with the recorded bound and zero operator fee', async () => {
  const args = inputs({ ethCall: async ({ data }) => {
    if (data.startsWith(selector(l1Method))) {
      assert.deepEqual(decodeCall(l1Method, data), [600n]);
      return word(BigInt(chain.pinnedReads.sampleTx.getL1FeeUpperBound_600_wei));
    }
    assert.deepEqual(decodeCall(operatorMethod, data), [200_000n]);
    return word(BigInt(chain.pinnedReads.operatorFee.getOperatorFee_200000gas_wei));
  } });
  args.tx.data = '0x' + '01'.repeat(557);
  args.gas.gasUsed = 200_000n;
  args.snapshot.baseFeePerGas = chain.pinnedReads.baseFeePerGas.value;
  args.tx.maxFeePerGas = BigInt(args.snapshot.baseFeePerGas) + 2n;
  args.settings.gasSafetyMarginBps = 0;
  const cost = await estimateCost(args);
  assert.deepEqual(cost.missing, []);
  assert.equal(cost.l1FeeInputBytes, 600);
  assert.equal(cost.l1FeeWithMarginWei, 6_607_001_447n);
  assert.equal(cost.totalCostWei, 1_006_661_201_447n);
});

test('the oracle includes RLP prefix growth when the signed payload crosses 255 bytes', async () => {
  for (const [dataBytes, unsignedSize, signedSize] of [[153, 191, 258], [154, 192, 260]]) {
    const args = inputs({ ethCall: async ({ data }) => {
      if (data.startsWith(selector(l1Method))) {
        assert.deepEqual(decodeCall(l1Method, data), [BigInt(unsignedSize)]);
      }
      return word(1n);
    } });
    args.tx.data = '0x' + '01'.repeat(dataBytes);
    const cost = await estimateCost(args);
    assert.equal(cost.incomplete, false);
    assert.equal(serializeEip1559({ ...args.tx, chainId: 8453n }).length, signedSize);
    assert.equal(cost.l1FeeSignedSizeBoundBytes, unsignedSize + 68);
    assert.ok(signedSize <= cost.l1FeeSignedSizeBoundBytes);
  }
});

test('prices the envelope tip including max-fee headroom and counts a nonzero loan fee once', async () => {
  for (const [maxFeePerGas, effectiveTip, total] of [[17n, 7n, 4_080_045n], [21n, 8n, 4_320_047n]]) {
    const args = inputs({ loanFeeWei: 9n, ethCall: async ({ data }) =>
      word(data.startsWith(selector(l1Method)) ? 1n : 0n) });
    Object.assign(args.tx, { maxFeePerGas, maxPriorityFeePerGas: 8n });
    const cost = await estimateCost(args);
    assert.equal(cost.configuredPriorityFeePerGasWei, 2n);
    assert.equal(cost.priorityFeePerGasWei, effectiveTip);
    assert.equal(cost.operatorFeeWei, 0n);
    assert.equal(cost.totalCostWei, total);
  }
});

for (const [label, change, reason, calls] of [
  ['missing gas', (args) => { args.gas = null; }, 'fullTransactionGas', 1],
  ['zero gas', (args) => { args.gas.gasUsed = 0n; }, 'fullTransactionGas', 1],
  ['negative gas', (args) => { args.gas.gasUsed = -1n; }, 'fullTransactionGas', 1],
  ['gas below intrinsic', (args) => { args.gas.gasUsed = 21_063n; }, 'calldataGasFloor', 1],
  ['gas above intrinsic but below the calldata floor', (args) => {
    args.tx.data = '0x000001ff';
    args.gas.gasUsed = 21_099n;
  }, 'calldataGasFloor', 1],
  ['diagnostic gas', (args) => { args.gas.source = 'quoter'; }, 'fullTransactionGas', 1],
  ['wrong gas block', (args) => { args.gas.sourceBlockHash = '0x' + 'ff'.repeat(32); }, 'gasSourceBlockHash', 1],
  ['missing envelope', (args) => { args.tx = null; }, 'txEnvelope', 1],
  ['malformed envelope', (args) => { args.tx.data = '0x1'; }, 'invalidTxEnvelope', 1],
  ['wrong envelope chain', (args) => { args.tx.chainId = 1n; }, 'invalidTxEnvelope', 1],
  ['nonempty access list', (args) => { args.tx.accessList = [{ address: to, storageKeys: [] }]; }, 'invalidTxEnvelope', 1],
  ['nonzero transaction value', (args) => { args.tx.value = 1n; }, 'nonzeroTxValue', 2],
  ['gas limit below padded gas', (args) => { args.tx.gasLimit = 240_001n; }, 'gasLimit', 2],
  ['gas limit below calldata floor with no trusted measurement', (args) => {
    args.gas = null;
    args.tx.gasLimit = 21_159n;
  }, 'gasLimit', 1],
  ['low priority cap', (args) => { args.tx.maxPriorityFeePerGas = 1n; }, 'maxPriorityFeePerGas', 2],
  ['priority cap above max fee', (args) => { args.tx.maxPriorityFeePerGas = 13n; }, 'maxPriorityFeePerGas', 2],
  ['low max fee', (args) => { args.tx.maxFeePerGas = 11n; }, 'maxFeePerGas', 2],
  ['missing base fee', (args) => { args.snapshot.baseFeePerGas = null; }, 'baseFeePerGasWei', 2],
  ['negative gas margin', (args) => { args.settings.gasSafetyMarginBps = -1; }, 'gasSafetyMarginBps', 1],
  ['negative L1 margin', (args) => { args.settings.l1FeeSafetyMarginBps = -1; }, 'l1FeeSafetyMarginBps', 2],
  ['missing loan fee', (args) => { args.loanFeeWei = null; }, 'loanFeeWei', 2],
  ['missing verified oracle', (args) => { args.registry.feeOracle = null; }, 'feeOracle', 0],
]) {
  test(`${label} yields an incomplete cost`, async () => {
    let count = 0;
    const args = inputs({ ethCall: async () => { count++; return word(1n); } });
    change(args);
    const cost = await estimateCost(args);
    assert.equal(count, calls);
    assert.ok(cost.missing.includes(reason));
    assert.equal(cost.incomplete, true);
    assert.equal(cost.totalCostWei, null);
  });
}

test('keep independent oracle components and report missing or malformed responses', async () => {
  let count = 0;
  let cost = await estimateCost(inputs({
    ethCall: async () => {
      if (++count === 1) throw new Error('RPC failed');
      return word(0n);
    },
  }));
  assert.deepEqual(cost.missing, ['l1FeeWei']);
  assert.equal(cost.operatorFeeWei, 0n);
  assert.equal(cost.totalCostWei, null);

  count = 0;
  cost = await estimateCost(inputs({
    ethCall: async () => ++count === 1 ? word(1n) : '0x',
  }));
  assert.deepEqual(cost.missing, ['operatorFeeWei']);
  assert.equal(cost.l1FeeWithMarginWei, 2n);
  assert.equal(cost.totalCostWei, null);

  cost = await estimateCost(inputs({ ethCall: async () => word(0n) }));
  assert.deepEqual(cost.missing, ['l1FeeWei']);
  assert.equal(cost.operatorFeeWei, 0n);
  assert.equal(cost.totalCostWei, null);
});

test('propagate snapshot rejection from either oracle call', async () => {
  for (const [ErrorType, rejectCall] of [[ReorgError, 1], [StaleError, 2]]) {
    let count = 0;
    const failure = new ErrorType('snapshot rejected');
    const args = inputs({ ethCall: async () => {
      if (++count === rejectCall) throw failure;
      return word(0n);
    } });
    await assert.rejects(estimateCost(args), (error) => error === failure);
    assert.equal(count, rejectCall);
  }
});
