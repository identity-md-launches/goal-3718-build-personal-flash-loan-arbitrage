import multicallAbi from '../../evidence/abi/opstack/Multicall3.json' with { type: 'json' };
import { abiFunction } from './call.mjs';

const aggregate3 = abiFunction(multicallAbi, 'aggregate3');

export function buildAggregate3Call({ multicall, calls }) {
  return aggregate3.build(multicall, [calls.map(({ to, allowFailure, data }) => [to, allowFailure, data])]);
}

export function decodeAggregate3(result) {
  const [results] = aggregate3.decode(result);
  return results.map(([success, returnData]) => ({ success, returnData }));
}
