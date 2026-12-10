import { createHash } from 'node:crypto';
import { JOURNAL_BIGINT_FIELDS, restoreBigInts, toCsv } from './store/index.mjs';

const CSV_COLUMNS = [
  'kind', 'id', 'block_number', 'block_hash', 'route_key', 'amount_in_wei',
  'gross_delta_wei', 'net_wei', 'status',
];

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const poolAddresses = (quote) => [quote.firstPool.toLowerCase(), quote.secondPool.toLowerCase()];
const quoteKey = (quote) => [quote.snapshot.hash, quote.amountInWei, ...poolAddresses(quote)].join(':');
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

function incompleteReasons(quote) {
  const reasons = new Set(quote.cost?.missing ?? []);
  if (quote.error) reasons.add(quote.error);
  // No execution estimate is needed when even the gross round trip loses WETH.
  if (quote.cost == null && quote.grossDeltaWei != null && quote.grossDeltaWei <= 0n) return [];
  if (!quote.cost) reasons.add('cost_unavailable');
  else if ((quote.cost.incomplete !== false || quote.cost.totalCostWei == null) &&
           reasons.size === 0) reasons.add('cost_incomplete');
  if (quote.netWei == null && reasons.size === 0) reasons.add('net_unavailable');
  return [...reasons].sort();
}

function isQualifying(quote) {
  return quote.qualifies === true && quote.cost?.incomplete === false && quote.cost.totalCostWei != null &&
    quote.execution?.incomplete !== true && incompleteReasons(quote).length === 0 &&
    quote.netWei > 0n && quote.minNetMarginWei != null &&
    quote.netWei >= quote.minNetMarginWei;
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
  for (const [blockHash, snapshotQuotes] of groupBy(quotes, (quote) => quote.snapshot.hash)) {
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
    distinctSnapshotCount: new Set(quotes.map((quote) => quote.snapshot.hash)).size,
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
  const orphanedHashes = new Set(ofKind('delayed_recheck').filter(row => row.originalCanonical === false)
    .map(row => row.originalSnapshot?.hash).filter(Boolean));
  const canonicalQuotes = quotes.filter(quote => !orphanedHashes.has(quote.snapshot.hash));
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
    distinctSnapshotCount: new Set(sightings.map((quote) => quote.snapshot.hash)).size,
  })).sort((a, b) => compare(a.orderedRoute, b.orderedRoute));

  let rpcAttempts = 0;
  let rpcSpendNanoUsd = null;
  let unpricedRunCount = 0;
  for (const run of runs) {
    if (!Number.isSafeInteger(run.rpcAttempts) || run.rpcAttempts < 0 ||
        !Number.isSafeInteger(rpcAttempts + run.rpcAttempts)) {
      throw new RangeError('RPC attempts must be exact nonnegative safe integers');
    }
    rpcAttempts += run.rpcAttempts;
    if (run.rpcAttempts === 0) continue;
    if (run.rpcSpendNanoUsd == null) unpricedRunCount += 1;
    else rpcSpendNanoUsd = (rpcSpendNanoUsd ?? 0n) + run.rpcSpendNanoUsd;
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
    rejectedQuotes: quotes.filter(quote => orphanedHashes.has(quote.snapshot.hash) || !isQualifying(quote)).map(quote => {
      const reasons = incompleteReasons(quote);
      if (quote.error && !reasons.includes(quote.error)) reasons.push(quote.error);
      if (orphanedHashes.has(quote.snapshot.hash)) reasons.push('original_block_orphaned');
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
    rpcSpendNanoUsd,
    unpricedRunCount,
    readStats: records.stats == null ? null : structuredClone(records.stats),
  };
}

/** Render comparison and outcome rows in the documented CSV format. */
export function renderCsv(report) {
  const observations = [
    ...report.qualifyingAlternatives, ...report.rechecks, ...report.forkSimulations,
  ];
  const rows = observations.map((record) => ({
    kind: record.kind,
    id: record.id,
    block_number: record.snapshot?.number,
    block_hash: record.snapshot?.hash,
    route_key: record.routeKey,
    amount_in_wei: record.amountInWei,
    gross_delta_wei: record.grossDeltaWei,
    net_wei: record.netWei,
    status: record.outcome ?? record.status ?? 'qualified',
  }));
  // A fork balance delta is measured after repayment and excludes execution
  // fees, so it cannot fill either the gross quote or the fully costed column.
  rows.push({ kind: 'realized_live', net_wei: 0n, status: 'no_live_trades' });
  return toCsv(rows, CSV_COLUMNS);
}
