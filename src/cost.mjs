import {
  CodecError, decodeResult, encodeCall, isHex, normalizeAddress, rlpEncodeHex, toBigInt,
} from './codec/index.mjs';
import { ReorgError, StaleError } from './rpc/client.mjs';

const BASE_CHAIN_ID = 8453n;
// Base predeploy and uint256 return types captured in evidence/chain.json
// and evidence/abi/opstack/GasPriceOracle.json.
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000f';
const L1_FEE_METHOD = 'getL1FeeUpperBound(uint256)';
// evidence/chain.json sampleTx documents the Fjord oracle's internal +68.
// Two RLP-encoded 32-byte scalars and parity add up to 67 bytes. An RLP
// list-length prefix can grow by one more byte at a size boundary.
const L1_ORACLE_SIGNATURE_BYTES = 68;
const OPERATOR_FEE_METHOD = 'getOperatorFee(uint256)';
const BPS = 10_000n;
const isBlockHash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const isMargin = value => Number.isSafeInteger(value) && value >= 0;

function txUint(value, name, bits) {
  const number = toBigInt(value, name);
  if (number < 0n || number >> bits !== 0n) {
    throw new RangeError(`${name} must fit in uint${bits}`);
  }
  return number;
}

export function serializeUnsignedTx(tx) {
  if ((tx.chainId !== undefined && txUint(tx.chainId, 'chainId', 64n) !== BASE_CHAIN_ID) ||
      (tx.accessList !== undefined && (!Array.isArray(tx.accessList) || tx.accessList.length !== 0))) {
    throw new CodecError('expected a Base transaction with an empty access list');
  }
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
  return typeof value === 'bigint' && value >= 0n && value < (1n << 256n);
}

function calldataGasFloor(data) {
  // Type 2 call with an empty access list. EIP-7623's total calldata floor
  // (10 per token) also exceeds standard intrinsic calldata gas (4 per token).
  let tokens = 0n;
  for (const byte of Buffer.from(data.slice(2), 'hex')) tokens += byte === 0 ? 1n : 4n;
  return 21_000n + 10n * tokens;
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
  const configuredPriorityFeePerGasWei = settings.priorityFee.wei;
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
    configuredPriorityFeePerGasWei,
    priorityFeePerGasWei: null,
    calldataGasFloor: null,
    l2BaseFeeWei: null,
    l2PriorityFeeWei: null,
    l1FeeWei: null,
    l1FeeWithMarginWei: null,
    operatorFeeWei: null,
    txEnvelope: tx ?? null,
    serializedTxBytes: null,
    l1FeeMethod: L1_FEE_METHOD,
    l1FeeInputBytes: null,
    l1FeeOracleSignatureBytes: L1_ORACLE_SIGNATURE_BYTES,
    l1FeeSignedSizeBoundBytes: null,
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
  if (!isMargin(gasSafetyMarginBps)) missing.push('gasSafetyMarginBps');
  if (!isMargin(l1FeeSafetyMarginBps)) missing.push('l1FeeSafetyMarginBps');

  if (!isUint(gas?.gasUsed) || gas.gasUsed === 0n || gas.gasUsed >= (1n << 64n) ||
      !['forkTransaction', 'pinnedEstimateGas'].includes(gas.source)) {
    missing.push('fullTransactionGas');
  } else if (!isBlockHash(gas.sourceBlockHash) || !isBlockHash(snapshot.hash) ||
      gas.sourceBlockHash.toLowerCase() !== snapshot.hash.toLowerCase()) {
    missing.push('gasSourceBlockHash');
  } else if (isMargin(gasSafetyMarginBps)) {
    cost.gasWithMargin = withMargin(gas.gasUsed, gasSafetyMarginBps);
  }

  let unsignedTx = null;
  if (tx == null) {
    missing.push('txEnvelope');
  } else {
    try {
      unsignedTx = serializeUnsignedTx(tx);
      cost.serializedTxBytes = (unsignedTx.length - 2) / 2;
      cost.calldataGasFloor = calldataGasFloor(tx.data);
      cost.l1FeeSignedSizeBoundBytes = cost.serializedTxBytes + L1_ORACLE_SIGNATURE_BYTES;
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof CodecError)) throw error;
      missing.push('invalidTxEnvelope');
    }
  }

  if (unsignedTx !== null) {
    if (cost.gasWithMargin !== null && gas.gasUsed < cost.calldataGasFloor) {
      cost.gasWithMargin = null;
      missing.push('calldataGasFloor');
    }
    if (tx.gasLimit < cost.calldataGasFloor ||
        (cost.gasWithMargin !== null && tx.gasLimit < cost.gasWithMargin)) missing.push('gasLimit');
    if (BigInt(tx.value) !== 0n) missing.push('nonzeroTxValue');
    const priorityCap = BigInt(tx.maxPriorityFeePerGas);
    const maxFee = BigInt(tx.maxFeePerGas);
    const priorityCapValid = isUint(configuredPriorityFeePerGasWei) &&
      priorityCap >= configuredPriorityFeePerGasWei && priorityCap <= maxFee;
    if (!priorityCapValid) missing.push('maxPriorityFeePerGas');
    if (cost.baseFeePerGasWei !== null && priorityCapValid) {
      const availableTip = maxFee - cost.baseFeePerGasWei;
      if (availableTip < configuredPriorityFeePerGasWei) {
        missing.push('maxFeePerGas');
      } else {
        cost.priorityFeePerGasWei = priorityCap < availableTip ? priorityCap : availableTip;
        if (cost.gasWithMargin !== null) {
          cost.l2BaseFeeWei = cost.gasWithMargin * cost.baseFeePerGasWei;
          cost.l2PriorityFeeWei = cost.gasWithMargin * cost.priorityFeePerGasWei;
        }
      }
    }
  }

  const address = registry.feeOracle?.address;
  if (registry.chainId !== Number(BASE_CHAIN_ID) ||
      typeof address !== 'string' || address.toLowerCase() !== GAS_PRICE_ORACLE) {
    missing.push('feeOracle');
  } else {
    if (unsignedTx !== null) {
      cost.l1FeeInputBytes = cost.serializedTxBytes;
      const upperBound = await readFee(ethCall, GAS_PRICE_ORACLE, L1_FEE_METHOD, BigInt(cost.l1FeeInputBytes));
      // The captured Base schedule has a positive data fee. Zero is not
      // supported as a usable bound by this evidence.
      if (upperBound !== null && upperBound > 0n) {
        cost.l1FeeWei = upperBound;
        if (isMargin(l1FeeSafetyMarginBps)) {
          cost.l1FeeWithMarginWei = withMargin(upperBound, l1FeeSafetyMarginBps);
        }
      }
    }
    if (cost.gasWithMargin !== null) {
      cost.operatorFeeWei = await readFee(ethCall, GAS_PRICE_ORACLE, OPERATOR_FEE_METHOD, cost.gasWithMargin);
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
