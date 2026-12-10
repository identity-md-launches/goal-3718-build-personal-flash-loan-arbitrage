import { createHash } from 'node:crypto';
import { serializeUnsignedTx } from './cost.mjs';
import { JOURNAL_BIGINT_FIELDS, restoreBigInts, toCsv } from './store/index.mjs';

const CSV_COLUMNS = [
  'kind', 'id', 'block_number', 'block_hash', 'route_key', 'amount_in_wei',
  'gross_delta_wei', 'net_wei', 'status', 'qualifies', 'reported_qualifies',
  'selected', 'exclusive_group_id', 'canonicality',
  'missing_cost', 'validation_errors', 'error', 'first_amount_out', 'second_amount_out',
  'loan_fee_wei', 'l2_base_fee_wei', 'l2_priority_fee_wei', 'l1_data_fee_wei',
  'operator_fee_wei', 'total_cost_wei', 'fork_delta_weth_wei', 'original_quote_id',
  'original_canonical', 'recheck_offset_blocks', 'recheck_target_block', 'recorded_at',
  'coverage_first_recorded_at', 'coverage_last_recorded_at',
  'coverage_observed_utc_days', 'coverage_distinct_block_count',
  'coverage_distinct_snapshot_count', 'coverage_first_block', 'coverage_last_block',
  'journal_first_recorded_at', 'journal_last_recorded_at',
  'scan_distinct_block_count', 'scan_first_block', 'scan_last_block',
  'rpc_attempts', 'rpc_priced_attempts',
  'rpc_unpriced_attempts', 'rpc_spend_nano_usd', 'rpc_unpriced_run_count',
];

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const poolAddresses = (quote) => [quote.firstPool.toLowerCase(), quote.secondPool.toLowerCase()];
const quoteKey = (quote) => [quote.snapshot.hash.toLowerCase(), quote.amountInWei, ...poolAddresses(quote)].join(':');
const orderedRoute = (quote) => [quote.chainId, ...poolAddresses(quote)].join(':');

function recordTime(record) {
  const time = Date.parse(record.recordedAt ?? record.time);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function sortedJson(value) {
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) =>
      `${JSON.stringify(key)}:${sortedJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Keep the earliest copy. For conflicting copies with identical stamps and IDs,
// compare their canonical payloads so iteration order cannot decide the result.
function compareCopies(a, b) {
  return compare(recordTime(a) ?? '', recordTime(b) ?? '') ||
    compare(a.id, b.id) || compare(sortedJson(a), sortedJson(b));
}

function deduplicate(records, keyOf) {
  const unique = new Map();
  for (const record of records) {
    const key = keyOf(record);
    const previous = unique.get(key);
    if (!previous || compareCopies(record, previous) < 0) unique.set(key, record);
  }
  return [...unique.values()].sort(compareCopies);
}

const uint = (value) => typeof value === 'bigint' && value >= 0n;
const positive = (value) => uint(value) && value > 0n;
const COST_PARTS = ['loanFeeWei', 'l2BaseFeeWei', 'l2PriorityFeeWei', 'l1FeeWithMarginWei', 'operatorFeeWei'];

// Validate the record's arithmetic before its own `qualifies` flag can affect selection.
// Missing measurements stay missing; a losing gross quote need not have an execution estimate.
function assessQuote(quote) {
  const errors = new Set();
  const missingCost = new Set();
  if (quote.chainId !== 8453) errors.add('wrong_chain');
  if (typeof quote.firstPool === 'string' && typeof quote.secondPool === 'string' &&
      quote.firstPool.toLowerCase() === quote.secondPool.toLowerCase()) errors.add('same_pool');
  if (!positive(quote.amountInWei)) errors.add('invalid_principal');
  if (!positive(quote.firstQuote?.amountOut)) errors.add('first_output_unavailable');
  if (!uint(quote.secondQuote?.amountOut)) errors.add('second_output_unavailable');
  if (typeof quote.grossDeltaWei !== 'bigint') errors.add('gross_unavailable');
  if (positive(quote.amountInWei) && uint(quote.secondQuote?.amountOut) &&
      typeof quote.grossDeltaWei === 'bigint' &&
      quote.grossDeltaWei !== quote.secondQuote.amountOut - quote.amountInWei) errors.add('gross_mismatch');

  const needsCost = quote.grossDeltaWei == null || quote.grossDeltaWei > 0n ||
    quote.netWei != null || quote.qualifies === true;
  if (needsCost) {
    const cost = quote.cost;
    if (cost == null) missingCost.add('cost_unavailable');
    else {
      for (const reason of Array.isArray(cost.missing) ? cost.missing : []) missingCost.add(reason);
      if (!Array.isArray(cost.missing)) missingCost.add('costMissingReasons');
      if (cost.incomplete !== false) missingCost.add('cost_incomplete');
      for (const field of COST_PARTS) if (!uint(cost[field])) missingCost.add(field);
      if (!uint(cost.totalCostWei)) missingCost.add('totalCostWei');
      if (!positive(cost.gasUsed)) missingCost.add('gasUsed');
      if (!positive(cost.gasWithMargin)) missingCost.add('gasWithMargin');
      if (!Number.isSafeInteger(cost.gasSafetyMarginBps) || cost.gasSafetyMarginBps < 0) missingCost.add('gasSafetyMarginBps');
      if (!Number.isSafeInteger(cost.l1FeeSafetyMarginBps) || cost.l1FeeSafetyMarginBps < 0) missingCost.add('l1FeeSafetyMarginBps');
      if (!uint(cost.baseFeePerGasWei)) missingCost.add('baseFeePerGasWei');
      if (!uint(quote.snapshot.baseFeePerGas)) missingCost.add('snapshotBaseFeePerGas');
      if (!uint(cost.priorityFeePerGasWei)) missingCost.add('priorityFeePerGasWei');
      if (!uint(cost.l1FeeWei)) missingCost.add('l1FeeWei');
      if (!Number.isSafeInteger(cost.serializedTxBytes) || cost.serializedTxBytes <= 0) missingCost.add('serializedTxBytes');
      if (cost.txEnvelope == null) missingCost.add('txEnvelope');
      if (!['forkTransaction', 'pinnedEstimateGas'].includes(cost.gasSource) ||
          typeof cost.gasSourceBlockHash !== 'string' ||
          cost.gasSourceBlockHash.toLowerCase() !== quote.snapshot.hash.toLowerCase()) missingCost.add('gasProvenance');
      if (COST_PARTS.every(field => uint(cost[field])) && uint(cost.totalCostWei) &&
          cost.totalCostWei !== COST_PARTS.reduce((sum, field) => sum + cost[field], 0n)) errors.add('total_cost_mismatch');
      if (uint(cost.baseFeePerGasWei) && uint(quote.snapshot.baseFeePerGas) &&
          cost.baseFeePerGasWei !== quote.snapshot.baseFeePerGas) errors.add('base_fee_mismatch');
      if (uint(cost.gasUsed) && uint(quote.execution?.gas?.gasUsed) &&
          cost.gasUsed !== quote.execution.gas.gasUsed) errors.add('execution_gas_mismatch');
      if (quote.execution?.gas && (quote.execution.gas.source !== cost.gasSource ||
          typeof quote.execution.gas.sourceBlockHash !== 'string' ||
          quote.execution.gas.sourceBlockHash.toLowerCase() !== quote.snapshot.hash.toLowerCase())) {
        errors.add('execution_gas_provenance_mismatch');
      }
      if (cost.txEnvelope != null) {
        if (String(cost.txEnvelope.chainId) !== '8453') errors.add('tx_chain_mismatch');
        try {
          const bytes = (serializeUnsignedTx(cost.txEnvelope).length - 2) / 2;
          if (Number.isSafeInteger(cost.serializedTxBytes) && cost.serializedTxBytes !== bytes) errors.add('serialized_size_mismatch');
        } catch { errors.add('invalid_tx_envelope'); }
        if (quote.execution?.tx && sortedJson(cost.txEnvelope) !== sortedJson(quote.execution.tx)) errors.add('execution_envelope_mismatch');
        if (positive(cost.gasWithMargin) && uint(cost.txEnvelope.gasLimit) &&
            cost.txEnvelope.gasLimit < cost.gasWithMargin) errors.add('gas_limit_below_margin');
        if (uint(cost.priorityFeePerGasWei) && uint(cost.txEnvelope.maxPriorityFeePerGas) &&
            cost.txEnvelope.maxPriorityFeePerGas < cost.priorityFeePerGasWei) errors.add('priority_cap_too_low');
        if (uint(cost.baseFeePerGasWei) && uint(cost.priorityFeePerGasWei) && uint(cost.txEnvelope.maxFeePerGas) &&
            cost.txEnvelope.maxFeePerGas < cost.baseFeePerGasWei + cost.priorityFeePerGasWei) errors.add('fee_cap_too_low');
      }
      if (positive(cost.gasWithMargin) && uint(cost.baseFeePerGasWei) && uint(cost.l2BaseFeeWei) &&
          cost.l2BaseFeeWei !== cost.gasWithMargin * cost.baseFeePerGasWei) errors.add('l2_base_fee_mismatch');
      if (positive(cost.gasWithMargin) && uint(cost.priorityFeePerGasWei) && uint(cost.l2PriorityFeeWei) &&
          cost.l2PriorityFeeWei !== cost.gasWithMargin * cost.priorityFeePerGasWei) errors.add('l2_priority_fee_mismatch');
      if (positive(cost.gasUsed) && positive(cost.gasWithMargin) && cost.gasWithMargin < cost.gasUsed) errors.add('gas_margin_mismatch');
      if (uint(cost.l1FeeWei) && uint(cost.l1FeeWithMarginWei) && cost.l1FeeWithMarginWei < cost.l1FeeWei) errors.add('l1_margin_mismatch');
      if (positive(cost.gasUsed) && positive(cost.gasWithMargin) &&
          Number.isSafeInteger(cost.gasSafetyMarginBps) && cost.gasSafetyMarginBps >= 0 &&
          cost.gasWithMargin !== (cost.gasUsed * (10000n + BigInt(cost.gasSafetyMarginBps)) + 9999n) / 10000n) {
        errors.add('gas_margin_mismatch');
      }
      if (uint(cost.l1FeeWei) && uint(cost.l1FeeWithMarginWei) &&
          Number.isSafeInteger(cost.l1FeeSafetyMarginBps) && cost.l1FeeSafetyMarginBps >= 0 &&
          cost.l1FeeWithMarginWei !== (cost.l1FeeWei * (10000n + BigInt(cost.l1FeeSafetyMarginBps)) + 9999n) / 10000n) {
        errors.add('l1_margin_mismatch');
      }
    }
    if (quote.execution?.incomplete !== false || !quote.execution?.gas || !quote.execution?.tx) {
      missingCost.add('execution_unavailable');
    }
    if (typeof quote.execution?.provenance?.origin?.hash !== 'string' ||
        quote.execution.provenance.origin.hash.toLowerCase() !== quote.snapshot.hash.toLowerCase()) {
      missingCost.add('executionProvenance');
    }
    if (quote.netWei == null) missingCost.add('net_unavailable');
    else if (typeof quote.netWei !== 'bigint') errors.add('invalid_net');
    else if (typeof quote.grossDeltaWei === 'bigint' && uint(cost?.totalCostWei) &&
        quote.netWei !== quote.grossDeltaWei - cost.totalCostWei) errors.add('net_mismatch');
  } else if (quote.netWei != null) errors.add('net_without_cost');
  if (quote.minNetMarginWei == null) errors.add('min_margin_unavailable');
  else if (!uint(quote.minNetMarginWei)) errors.add('invalid_min_margin');
  return { errors: [...errors].sort(), missingCost: [...missingCost].sort() };
}

function incompleteReasons(quote) {
  const { errors, missingCost } = assessQuote(quote);
  const reasons = new Set([...errors, ...missingCost]);
  if (quote.error && reasons.size > 0) reasons.add(quote.error);
  return [...reasons].sort();
}

function isQualifying(quote) {
  const assessment = assessQuote(quote);
  return quote.qualifies === true && quote.error == null &&
    assessment.errors.length === 0 && assessment.missingCost.length === 0 &&
    typeof quote.netWei === 'bigint' && quote.netWei > 0n &&
    uint(quote.minNetMarginWei) && quote.netWei >= quote.minNetMarginWei;
}

function groupBy(records, keyOf) {
  const groups = new Map();
  for (const record of records) {
    const key = keyOf(record);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return groups;
}

function selectAlternatives(quotes) {
  const winners = [];
  for (const [blockHash, snapshotQuotes] of groupBy(quotes, (quote) => quote.snapshot.hash.toLowerCase())) {
    // Union the two pools for every observed route, including routes that
    // could not be costed. Such a route can still connect two alternatives.
    const parent = new Map();
    function root(pool) {
      while (parent.has(pool)) pool = parent.get(pool);
      return pool;
    }
    for (const quote of snapshotQuotes) {
      const [first, second] = poolAddresses(quote).map(root);
      if (first !== second) parent.set(second, first);
    }

    for (const group of groupBy(snapshotQuotes, (quote) => root(poolAddresses(quote)[0])).values()) {
      const eligible = group.filter(isQualifying);
      eligible.sort((a, b) => compare(b.netWei, a.netWei) || compare(a.id, b.id));
      if (eligible.length === 0) continue;

      const pools = [...new Set(group.flatMap(poolAddresses))].sort();
      const exclusiveGroupId = createHash('sha256').update(['group', blockHash, ...pools].join(':')).digest('hex');
      winners.push({ ...eligible[0], exclusiveGroupId });
    }
  }
  return winners.sort(compareCopies);
}

function dateCoverage(records) {
  const times = records.map(recordTime).filter(Boolean).sort();
  return {
    firstRecordedAt: times[0] ?? null,
    lastRecordedAt: times.at(-1) ?? null,
    observedUtcDays: [...new Set(times.map((time) => time.slice(0, 10)))],
  };
}

function quoteCoverage(quotes) {
  const heights = [...new Set(quotes.map((quote) => quote.snapshot.number))].sort(compare);
  return {
    ...dateCoverage(quotes),
    distinctBlockCount: heights.length,
    distinctSnapshotCount: new Set(quotes.map((quote) => quote.snapshot.hash.toLowerCase())).size,
    firstBlock: heights[0] ?? null,
    lastBlock: heights.at(-1) ?? null,
  };
}

/** Summarize an in-memory journal or an openStore().read() iterator. */
export async function buildReport(records) {
  const byKind = new Map();
  for await (const record of records) {
    if (record.kind === 'realized_live') continue;
    const normalized = restoreBigInts(structuredClone(record), JOURNAL_BIGINT_FIELDS);
    const group = byKind.get(record.kind) ?? [];
    group.push(normalized);
    byKind.set(record.kind, group);
  }

  const ofKind = (kind) => byKind.get(kind) ?? [];
  const uniqueIds = (kind) => deduplicate(ofKind(kind), (record) => record.id);
  const quotesById = uniqueIds('quote');
  const quotes = deduplicate(quotesById, quoteKey);
  const quoteIds = new Map(quotes.map((quote) => [quoteKey(quote), quote.id]));
  const aliases = new Map(quotesById.map((quote) => [quote.id, quoteIds.get(quoteKey(quote))]));

  const rechecks = deduplicate(uniqueIds('delayed_recheck'), (record) =>
    JSON.stringify([aliases.get(record.originalQuoteId) ?? record.originalQuoteId, record.offsetBlocks]));
  const quoteById = new Map(quotes.map(quote => [quote.id, quote]));
  const orphanedHashes = new Set();
  for (const row of ofKind('delayed_recheck')) {
    if (row.originalCanonical !== false) continue;
    if (row.originalSnapshot?.hash) orphanedHashes.add(row.originalSnapshot.hash.toLowerCase());
    const aliased = quoteById.get(aliases.get(row.originalQuoteId) ?? row.originalQuoteId);
    if (aliased) orphanedHashes.add(aliased.snapshot.hash.toLowerCase());
  }
  const isOrphaned = quote => orphanedHashes.has(quote.snapshot.hash.toLowerCase());
  const canonicalQuotes = quotes.filter(quote => !isOrphaned(quote));
  const checksByQuote = groupBy(rechecks, record => aliases.get(record.originalQuoteId) ?? record.originalQuoteId);
  const unobservedRechecks = canonicalQuotes.filter(isQualifying).flatMap(quote => {
    const observed = checksByQuote.get(quote.id) ?? [];
    if (observed.some(check => check.originalCanonical === false)) return [];
    const completedOffsets = new Set(observed.map(check => check.offsetBlocks));
    return (quote.recheckBlockOffsets ?? []).filter(offset => !completedOffsets.has(offset)).map(offsetBlocks => ({
      originalQuoteId: quote.id, offsetBlocks, targetBlock: quote.snapshot.number + BigInt(offsetBlocks),
    }));
  });
  const forkSimulations = uniqueIds('fork_simulated');
  const runs = deduplicate(uniqueIds('run'), (record) => record.runId);

  const incompleteQuotes = quotes.flatMap((quote) => {
    const reasons = incompleteReasons(quote);
    return reasons.length ? [{ quoteId: quote.id, reasons }] : [];
  });
  const routeSightings = [...groupBy(quotes, orderedRoute)].map(([key, sightings]) => ({
    orderedRoute: key,
    routeKey: sightings[0].routeKey,
    quoteCount: sightings.length,
    distinctBlockCount: new Set(sightings.map((quote) => quote.snapshot.number)).size,
    distinctSnapshotCount: new Set(sightings.map((quote) => quote.snapshot.hash.toLowerCase())).size,
  })).sort((a, b) => compare(a.orderedRoute, b.orderedRoute));

  let rpcAttempts = 0;
  let rpcPricedAttempts = 0;
  let rpcUnpricedAttempts = 0;
  let rpcSpendNanoUsd = null;
  let unpricedRunCount = 0;
  for (const run of runs) {
    if (!Number.isSafeInteger(run.rpcAttempts) || run.rpcAttempts < 0 ||
        !Number.isSafeInteger(rpcAttempts + run.rpcAttempts)) {
      throw new RangeError('RPC attempts must be exact nonnegative safe integers');
    }
    rpcAttempts += run.rpcAttempts;
    if (run.rpcAttempts === 0) continue;
    if (run.rpcSpendNanoUsd == null) {
      unpricedRunCount += 1;
      rpcUnpricedAttempts += run.rpcAttempts;
    } else {
      rpcPricedAttempts += run.rpcAttempts;
      rpcSpendNanoUsd = (rpcSpendNanoUsd ?? 0n) + run.rpcSpendNanoUsd;
    }
  }

  return {
    quoteCount: quotes.length,
    quotes,
    duplicateQuoteCount: ofKind('quote').length - quotes.length,
    coverage: {
      journal: dateCoverage([...byKind.values()].flat()),
      quotes: quoteCoverage(quotes),
      scans: quoteCoverage(runs.filter(run => run.command === 'scan' && run.snapshot)),
    },
    scanRuns: runs.filter(run => run.command === 'scan').map(({ id, status, snapshot, quoteCount, errors }) => ({
      id, status, snapshot, quoteCount, errors,
    })),
    orphanedSnapshotHashes: [...orphanedHashes].sort(),
    rejectedQuotes: quotes.filter(quote => isOrphaned(quote) || !isQualifying(quote)).map(quote => {
      const reasons = incompleteReasons(quote);
      if (quote.error && !reasons.includes(quote.error)) reasons.push(quote.error);
      if (isOrphaned(quote)) reasons.push('original_block_orphaned');
      return { quoteId: quote.id, reasons: reasons.length ? reasons : ['does_not_meet_margin'] };
    }),
    routeSightings,
    incompleteQuoteCount: incompleteQuotes.length,
    incompleteQuotes,
    qualifyingAlternatives: selectAlternatives(canonicalQuotes),
    rechecks,
    unobservedRechecks,
    forkSimulations,
    realizedTradeCount: 0,
    realizedProfitWei: 0n,
    runCount: runs.length,
    rpcAttempts,
    rpcPricedAttempts,
    rpcUnpricedAttempts,
    rpcSpendNanoUsd,
    unpricedRunCount,
    readStats: records.stats == null ? null : structuredClone(records.stats),
  };
}

/** Render comparison and outcome rows in the documented CSV format. */
export function renderCsv(report) {
  const selectedIds = new Set(report.qualifyingAlternatives.map(quote => quote.id));
  const selectedGroups = new Map(report.qualifyingAlternatives.map(quote => [quote.id, quote.exclusiveGroupId]));
  const orphanedHashes = new Set(report.orphanedSnapshotHashes);
  const observations = [...report.quotes, ...report.rechecks, ...report.forkSimulations];
  const rows = observations.map((record) => {
    const evaluated = record.kind === 'quote' || record.kind === 'delayed_recheck';
    const assessment = evaluated ? assessQuote(record) : null;
    const orphaned = record.kind === 'quote' && orphanedHashes.has(record.snapshot.hash.toLowerCase());
    const qualifies = evaluated && isQualifying(record) && !orphaned && record.originalCanonical !== false;
    const selected = record.kind === 'quote' && selectedIds.has(record.id);
    let status = record.outcome ?? record.status;
    if (record.kind === 'quote') {
      if (orphaned) status = 'orphaned';
      else if (assessment.errors.length) status = 'invalid';
      else if (assessment.missingCost.length) status = 'incomplete';
      else if (selected) status = 'selected';
      else if (qualifies) status = 'qualified_alternative';
      else if (record.error && record.grossDeltaWei > 0n) status = 'error';
      else if (record.grossDeltaWei <= 0n || record.netWei < 0n) status = 'loss';
      else status = 'below_margin';
    }
    return {
    kind: record.kind,
    id: record.id,
    block_number: record.snapshot?.number,
    block_hash: record.snapshot?.hash,
    route_key: record.routeKey,
    amount_in_wei: record.amountInWei,
    gross_delta_wei: record.grossDeltaWei,
    net_wei: record.netWei,
    status,
    qualifies: evaluated ? qualifies : null,
    reported_qualifies: evaluated ? record.qualifies : null,
    selected: record.kind === 'quote' ? selected : null,
    exclusive_group_id: selected ? selectedGroups.get(record.id) : null,
    canonicality: record.kind === 'quote' ? (orphaned ? 'orphaned' : 'not_flagged') :
      record.kind === 'delayed_recheck' ? (record.originalCanonical === false ? 'original_orphaned' :
        record.originalCanonical === true ? 'original_canonical' : 'original_unknown') : null,
    missing_cost: assessment?.missingCost.join('|'),
    validation_errors: assessment?.errors.join('|'),
    error: record.error,
    first_amount_out: record.firstQuote?.amountOut,
    second_amount_out: record.secondQuote?.amountOut,
    loan_fee_wei: record.cost?.loanFeeWei,
    l2_base_fee_wei: record.cost?.l2BaseFeeWei,
    l2_priority_fee_wei: record.cost?.l2PriorityFeeWei,
    l1_data_fee_wei: record.cost?.l1FeeWithMarginWei,
    operator_fee_wei: record.cost?.operatorFeeWei,
    total_cost_wei: record.cost?.totalCostWei,
    fork_delta_weth_wei: record.kind === 'fork_simulated' ? record.deltaWethWei : null,
    original_quote_id: record.originalQuoteId ?? record.quoteId,
    original_canonical: record.originalCanonical,
    recheck_offset_blocks: record.offsetBlocks,
    recheck_target_block: record.targetBlock,
    recorded_at: recordTime(record),
    };
  });
  // A fork balance delta is measured after repayment and excludes execution
  // fees, so it cannot fill either the gross quote or the fully costed column.
  rows.push({
    kind: 'realized_live', net_wei: 0n, status: 'no_live_trades',
    coverage_first_recorded_at: report.coverage.quotes.firstRecordedAt,
    coverage_last_recorded_at: report.coverage.quotes.lastRecordedAt,
    coverage_observed_utc_days: report.coverage.quotes.observedUtcDays.join('|'),
    coverage_distinct_block_count: report.coverage.quotes.distinctBlockCount,
    coverage_distinct_snapshot_count: report.coverage.quotes.distinctSnapshotCount,
    coverage_first_block: report.coverage.quotes.firstBlock,
    coverage_last_block: report.coverage.quotes.lastBlock,
    journal_first_recorded_at: report.coverage.journal.firstRecordedAt,
    journal_last_recorded_at: report.coverage.journal.lastRecordedAt,
    scan_distinct_block_count: report.coverage.scans.distinctBlockCount,
    scan_first_block: report.coverage.scans.firstBlock,
    scan_last_block: report.coverage.scans.lastBlock,
    rpc_attempts: report.rpcAttempts,
    rpc_priced_attempts: report.rpcPricedAttempts,
    rpc_unpriced_attempts: report.rpcUnpricedAttempts,
    rpc_spend_nano_usd: report.rpcSpendNanoUsd,
    rpc_unpriced_run_count: report.unpricedRunCount,
  });
  return toCsv(rows, CSV_COLUMNS);
}
