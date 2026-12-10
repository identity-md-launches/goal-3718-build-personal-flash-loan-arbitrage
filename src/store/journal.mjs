const COST_INTEGERS = [
  'loanFeeWei', 'gasUsed', 'gasWithMargin', 'baseFeePerGasWei',
  'configuredPriorityFeePerGasWei', 'priorityFeePerGasWei', 'calldataGasFloor',
  'l2BaseFeeWei', 'l2PriorityFeeWei', 'l1FeeWei',
  'l1FeeWithMarginWei', 'operatorFeeWei', 'totalCostWei',
  'txEnvelope.chainId', 'txEnvelope.nonce', 'txEnvelope.gasLimit', 'txEnvelope.maxFeePerGas',
  'txEnvelope.maxPriorityFeePerGas', 'txEnvelope.value',
];

export const JOURNAL_BIGINT_FIELDS = [
  'lenderLiquidityWei', 'amountInWei', 'grossDeltaWei', 'netWei', 'minNetMarginWei',
  'originalSnapshot.number', 'originalSnapshot.timestamp', 'originalSnapshot.baseFeePerGas',
  'snapshot.number', 'snapshot.timestamp', 'snapshot.baseFeePerGas', 'targetBlock',
  'initialWethWei', 'afterRepayWethWei', 'deltaWethWei', 'gas.gasUsed',
  'rpcChainId', 'rpcSpendNanoUsd', 'execution.gas.gasUsed',
  'execution.provenance.origin.number', 'execution.provenance.origin.timestamp',
  'execution.provenance.origin.baseFeePerGas', 'execution.provenance.amountIn',
  'execution.provenance.minFirstOut', 'execution.provenance.minFinalOut',
  'execution.provenance.callerFundingWei', 'execution.provenance.estimateGasCeiling',
  'execution.provenance.afterRepayWethWei',
  ...COST_INTEGERS.filter(field => field.startsWith('txEnvelope.')).map(field =>
    field.replace('txEnvelope.', 'execution.tx.')),
  ...['firstQuote', 'secondQuote'].flatMap((leg) =>
    ['amountOut', 'sqrtPriceX96After', 'quoterGasEstimate'].map((field) => `${leg}.${field}`)),
  ...COST_INTEGERS.map((field) => `cost.${field}`),
];

const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const address = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value);
const uint = value => typeof value === 'bigint' && value >= 0n;
const snapshot = value => hash(value?.hash) && uint(value.number) && uint(value.timestamp) &&
  (value.baseFeePerGas == null || uint(value.baseFeePerGas));
const text = value => typeof value === 'string' && value.length > 0;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const reasons = value => value == null || (Array.isArray(value) && value.every(text));

function validRecord(record) {
  if (!text(record.id) || !text(record.runId)) return false;
  if (record.kind === 'run') return Number.isSafeInteger(record.rpcAttempts) &&
    record.rpcAttempts >= 0 && (record.rpcSpendNanoUsd == null || uint(record.rpcSpendNanoUsd)) &&
    (record.snapshot == null || snapshot(record.snapshot));
  if (record.kind === 'preflight') return record.snapshot == null || snapshot(record.snapshot);
  if (!snapshot(record.snapshot) || !address(record.firstPool) || !address(record.secondPool) ||
      !text(record.routeKey) || !uint(record.amountInWei)) return false;
  if (!reasons(record.cost?.missing) || !reasons(record.execution?.missing)) return false;
  if (record.kind === 'quote') return record.recheckBlockOffsets == null ||
    (Array.isArray(record.recheckBlockOffsets) && record.recheckBlockOffsets.every(positiveInt));
  if (record.kind === 'delayed_recheck') return text(record.originalQuoteId) &&
    positiveInt(record.offsetBlocks) && snapshot(record.originalSnapshot);
  return true;
}

/** Read scanner records with the store's streaming statistics and line diagnostics. */
export function readJournal(store, options = {}) {
  return store.read({ ...options, bigints: JOURNAL_BIGINT_FIELDS, validate: validRecord });
}
