import {
  CodecError, decodeResult, encodeCall, isHex, normalizeAddress, rlpEncodeHex, toBigInt,
} from './codec/index.mjs';
import { ReorgError, StaleError } from './rpc/client.mjs';

const BASE_CHAIN_ID = 8453n;
// Base predeploy and uint256 return types captured in evidence/chain.json
// and evidence/abi/opstack/GasPriceOracle.json.
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000f';
const L1_FEE_METHOD = 'getL1Fee(bytes)';
const OPERATOR_FEE_METHOD = 'getOperatorFee(uint256)';
const BPS = 10_000n;

function txUint(value, name, bits) {
  const number = toBigInt(value, name);
  if (number < 0n || number >> bits !== 0n) {
    throw new RangeError(`${name} must fit in uint${bits}`);
  }
  return number;
}

export function serializeUnsignedTx(tx) {
  if (!isHex(tx.data)) throw new CodecError('transaction data must be hex bytes');
  return '0x02' + rlpEncodeHex([
    BASE_CHAIN_ID,
    txUint(tx.nonce, 'nonce', 64n),
    txUint(tx.maxPriorityFeePerGas, 'maxPriorityFeePerGas', 256n),
    txUint(tx.maxFeePerGas, 'maxFeePerGas', 256n),
    txUint(tx.gasLimit, 'gasLimit', 64n),
    normalizeAddress(tx.to),
    txUint(tx.value, 'value', 256n),
    tx.data,
    [],
  ]).slice(2);
}

function withMargin(value, marginBps) {
  return (value * (BPS + BigInt(marginBps)) + BPS - 1n) / BPS;
}

function isUint(value) {
  return typeof value === 'bigint' && value >= 0n;
}

async function readFee(ethCall, to, method, arg) {
  try {
    const result = await ethCall({ to, data: encodeCall(method, [arg]) });
    if (!isHex(result) || result.length !== 66) return null;
    return decodeResult(['uint256'], result)[0];
  } catch (error) {
    if (error instanceof ReorgError || error instanceof StaleError) throw error;
    return null;
  }
}

// The caller supplies full-transaction gas for this envelope and binds ethCall
// to the canonical quote snapshot. The caller also verifies the lender fee.
export async function estimateCost({ settings, snapshot, registry, ethCall, loanFeeWei, gas, tx }) {
  const { gasSafetyMarginBps, l1FeeSafetyMarginBps } = settings;
  const priorityFeePerGasWei = settings.priorityFee.wei;
  const blockBaseFee = snapshot.baseFeePerGas;
  // The foundation RPC helper also returns safe integer Numbers.
  const baseFee = Number.isSafeInteger(blockBaseFee) ? BigInt(blockBaseFee) : blockBaseFee;

  const cost = {
    loanFeeWei: isUint(loanFeeWei) ? loanFeeWei : null,
    gasUsed: gas?.gasUsed ?? null,
    gasSource: gas?.source ?? null,
    gasSourceBlockHash: gas?.sourceBlockHash ?? null,
    gasWithMargin: null,
    baseFeePerGasWei: isUint(baseFee) ? baseFee : null,
    priorityFeePerGasWei,
    l2BaseFeeWei: null,
    l2PriorityFeeWei: null,
    l1FeeWei: null,
    l1FeeWithMarginWei: null,
    operatorFeeWei: null,
    txEnvelope: tx ?? null,
    serializedTxBytes: null,
    l1FeeMethod: L1_FEE_METHOD,
    operatorFeeMethod: OPERATOR_FEE_METHOD,
    gasSafetyMarginBps,
    l1FeeSafetyMarginBps,
    totalCostWei: null,
    incomplete: true,
    missing: [],
  };
  const { missing } = cost;
  if (cost.loanFeeWei === null) missing.push('loanFeeWei');
  if (cost.baseFeePerGasWei === null) missing.push('baseFeePerGasWei');

  if (!isUint(gas?.gasUsed) || !['forkTransaction', 'pinnedEstimateGas'].includes(gas.source)) {
    missing.push('fullTransactionGas');
  } else if (typeof gas.sourceBlockHash !== 'string' ||
      gas.sourceBlockHash.toLowerCase() !== snapshot.hash.toLowerCase()) {
    missing.push('gasSourceBlockHash');
  } else {
    cost.gasWithMargin = withMargin(gas.gasUsed, gasSafetyMarginBps);
  }

  let unsignedTx = null;
  if (tx == null) {
    missing.push('txEnvelope');
  } else {
    try {
      unsignedTx = serializeUnsignedTx(tx);
      cost.serializedTxBytes = (unsignedTx.length - 2) / 2;
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof CodecError)) throw error;
      missing.push('invalidTxEnvelope');
    }
  }

  if (unsignedTx !== null) {
    if (cost.gasWithMargin !== null && tx.gasLimit < cost.gasWithMargin) missing.push('gasLimit');
    const priorityCapValid = tx.maxPriorityFeePerGas >= priorityFeePerGasWei &&
      tx.maxPriorityFeePerGas <= tx.maxFeePerGas;
    if (!priorityCapValid) missing.push('maxPriorityFeePerGas');
    if (tx.maxFeePerGas < (cost.baseFeePerGasWei ?? 0n) + priorityFeePerGasWei) {
      missing.push('maxFeePerGas');
    } else if (priorityCapValid && cost.baseFeePerGasWei !== null && cost.gasWithMargin !== null) {
      cost.l2BaseFeeWei = cost.gasWithMargin * cost.baseFeePerGasWei;
      cost.l2PriorityFeeWei = cost.gasWithMargin * priorityFeePerGasWei;
    }
  }

  const oracle = registry.feeOracle?.address?.toLowerCase();
  if (registry.chainId !== Number(BASE_CHAIN_ID) || oracle !== GAS_PRICE_ORACLE) {
    missing.push('feeOracle');
  } else {
    if (unsignedTx !== null) {
      cost.l1FeeWei = await readFee(ethCall, oracle, L1_FEE_METHOD, unsignedTx);
      if (cost.l1FeeWei !== null) cost.l1FeeWithMarginWei = withMargin(cost.l1FeeWei, l1FeeSafetyMarginBps);
    }
    if (cost.gasWithMargin !== null) {
      cost.operatorFeeWei = await readFee(ethCall, oracle, OPERATOR_FEE_METHOD, cost.gasWithMargin);
    }
  }
  if (cost.l1FeeWei === null) missing.push('l1FeeWei');
  if (cost.operatorFeeWei === null) missing.push('operatorFeeWei');

  if (missing.length === 0) {
    cost.incomplete = false;
    cost.totalCostWei = cost.loanFeeWei + cost.l2BaseFeeWei + cost.l2PriorityFeeWei +
      cost.l1FeeWithMarginWei + cost.operatorFeeWei;
  }
  return cost;
}
