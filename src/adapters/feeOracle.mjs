import oracleAbi from '../../evidence/abi/opstack/GasPriceOracle.json' with { type: 'json' };
import { abiFunction } from './call.mjs';

const getL1Fee = abiFunction(oracleAbi, 'getL1Fee');
const getOperatorFee = abiFunction(oracleAbi, 'getOperatorFee');

export function buildL1FeeCall({ oracle, unsignedTx }) {
  return getL1Fee.build(oracle, [unsignedTx]);
}

export function decodeL1Fee(result) {
  return getL1Fee.decode(result)[0];
}

export function buildOperatorFeeCall({ oracle, gasUsed }) {
  return getOperatorFee.build(oracle, [gasUsed]);
}

export function decodeOperatorFee(result) {
  return getOperatorFee.decode(result)[0];
}
