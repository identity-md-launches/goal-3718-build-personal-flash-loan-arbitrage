import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildReport, renderCsv } from '../../src/report.mjs';
import { serializeUnsignedTx } from '../../src/cost.mjs';
import { openStore } from '../../src/store/index.mjs';

// Synthetic journal fixtures for the scan, cost and fork module interfaces.
const day = '2026-12-01T12:00:00.000Z';
const later = '2026-12-03T12:00:00.000Z';
const huge = 90071992547409930n;
const address = (index) => `0x${index.toString(16).padStart(40, '0')}`;
const snapshot = (number, hashNumber = number) => ({
  number, hash: `0x${hashNumber.toString(16).padStart(64, '0')}`,
  timestamp: 1796126400n, baseFeePerGas: 1n,
});

const base = (kind, id) => ({ kind, id, schemaVersion: 1, chainId: 8453, runId: 'session', recordedAt: day });
const txEnvelope = { chainId: 8453n, nonce: 0n, maxPriorityFeePerGas: 1n, maxFeePerGas: 2n,
  gasLimit: 1n, to: address(99), value: 0n, data: '0x' };
const completeCost = (totalCostWei, blockHash) => ({
  incomplete: false, missing: [], loanFeeWei: 0n, gasUsed: 1n, gasWithMargin: 1n,
  gasSource: 'pinnedEstimateGas', gasSourceBlockHash: blockHash,
  baseFeePerGasWei: 1n, priorityFeePerGasWei: 1n,
  l2BaseFeeWei: 1n, l2PriorityFeeWei: 1n, l1FeeWei: 1n, l1FeeWithMarginWei: 1n,
  operatorFeeWei: totalCostWei - 3n, totalCostWei,
  serializedTxBytes: (serializeUnsignedTx(txEnvelope).length - 2) / 2,
  gasSafetyMarginBps: 0, l1FeeSafetyMarginBps: 0,
  txEnvelope,
});
const quote = (id, first, second, overrides = {}) => {
  const snap = overrides.snapshot ?? snapshot(huge);
  const amountInWei = overrides.amountInWei ?? huge;
  const firstQuote = overrides.firstQuote ?? { amountOut: amountInWei + 5n, sqrtPriceX96After: 1n,
    initializedTicksCrossed: 0, quoterGasEstimate: 42n };
  const secondQuote = overrides.secondQuote ?? { amountOut: amountInWei + huge + 4n,
    sqrtPriceX96After: 1n, initializedTicksCrossed: 0, quoterGasEstimate: 45n };
  const grossDeltaWei = overrides.grossDeltaWei ?? secondQuote.amountOut - amountInWei;
  const netWei = overrides.netWei === undefined ? huge : overrides.netWei;
  const cost = overrides.cost === undefined && typeof netWei === 'bigint' ?
    completeCost(grossDeltaWei - netWei, snap.hash) : overrides.cost;
  return {
    ...base('quote', id), snapshot: snap, firstPool: address(first), secondPool: address(second),
    intermediateToken: address(12), routeKey: `8453:${first}:${second}`,
    amountInWei, lenderLiquidityWei: huge * 10n, firstQuote, secondQuote,
    grossDeltaWei, netWei, cost, execution: {
      incomplete: false, gas: { gasUsed: 1n, source: 'pinnedEstimateGas', sourceBlockHash: snap.hash },
      tx: txEnvelope, provenance: { origin: snap },
    },
    minNetMarginWei: 1n, qualifies: true, error: null, exclusiveGroupId: id,
    recheckBlockOffsets: [1, 3, 10], ...overrides,
  };
};

function csvRows(csv) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (ch === '"') {
      if (quoted && csv[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) { row.push(field); field = ''; }
    else if (ch === '\r' && csv[i + 1] === '\n' && !quoted) {
      row.push(field); rows.push(row); row = []; field = ''; i++;
    } else field += ch;
  }
  const [headers, ...data] = rows;
  return data.map(fields => Object.fromEntries(headers.map((header, i) => [header, fields[i]])));
}

test('deduplicates restarts and selects across transitive overlap, reverse routes and sizes', async () => {
  const original = quote('z', 1, 2);
  const duplicate = { ...original, id: 'retry', runId: 'restart', recordedAt: later, netWei: huge + 1000n };
  const records = [
    original, duplicate, original,
    quote('bridge', 2, 3, { netWei: null, qualifies: false, cost: null }),
    quote('a', 3, 4),
    quote('reverse', 2, 1, { netWei: huge - 1n }),
    quote('larger', 1, 2, { amountInWei: huge + 1n }),
    quote('independent', 5, 6),
    quote('second-sighting', 1, 2, { snapshot: snapshot(huge + 3n), recordedAt: later }),
    quote('same-height-other-hash', 1, 2, { snapshot: snapshot(huge, huge + 1n) }),
  ];
  const report = await buildReport(records);
  assert.equal(report.quoteCount, 8);
  assert.equal(report.duplicateQuoteCount, 2);
  assert.deepEqual(report.qualifyingAlternatives.map(({ id }) => id),
    ['a', 'independent', 'same-height-other-hash', 'second-sighting']);
  assert.equal(new Set(report.qualifyingAlternatives.map((item) => item.exclusiveGroupId)).size, 4);
  assert.deepEqual(report.routeSightings.find((item) => item.routeKey === original.routeKey), {
    orderedRoute: `8453:${address(1)}:${address(2)}`, routeKey: original.routeKey,
    quoteCount: 4, distinctBlockCount: 2, distinctSnapshotCount: 3,
  });
  assert.equal(report.coverage.quotes.firstBlock, huge);
  assert.equal(report.coverage.quotes.lastBlock, huge + 3n);
  assert.deepEqual(report.coverage.quotes.observedUtcDays, ['2026-12-01', '2026-12-03']);
  assert.deepEqual(await buildReport(records.toReversed()), report);
});

test('retains negative estimates and reports incomplete reasons while filtering by exact threshold', async () => {
  const report = await buildReport([
    quote('negative', 1, 2, { netWei: -huge }),
    quote('at-threshold', 3, 4, { netWei: huge + 1n, minNetMarginWei: huge + 1n }),
    quote('below', 5, 6, { netWei: huge, minNetMarginWei: huge + 1n }),
    quote('zero', 7, 8, { netWei: 0n, minNetMarginWei: 0n }),
    quote('unknown', 9, 10, { netWei: null, error: 'quote timeout', cost: null }),
    quote('inconsistent', 10, 11, { cost: { incomplete: true, totalCostWei: null, missing: ['operator_fee', 'operator_fee'] } }),
  ]);
  assert.equal(report.quotes.find(({ id }) => id === 'negative').netWei, -huge);
  assert.deepEqual(report.qualifyingAlternatives.map(({ id }) => id), ['at-threshold']);
  assert.equal(report.incompleteQuoteCount, 2);
  assert(report.incompleteQuotes.find(row => row.quoteId === 'inconsistent').reasons.includes('operator_fee'));
  assert(report.incompleteQuotes.find(row => row.quoteId === 'unknown').reasons.includes('cost_unavailable'));
  assert(report.incompleteQuotes.find(row => row.quoteId === 'unknown').reasons.includes('quote timeout'));
});

test('preserves later rechecks and local fork losses or reverts while keeping live profit zero', async () => {
  const original = quote('original', 1, 2);
  const duplicate = { ...original, id: 'restart', recordedAt: later };
  const recheck = {
    ...original, ...base('delayed_recheck', 'check'), originalQuoteId: original.id,
    originalSnapshot: original.snapshot, offsetBlocks: 3, targetBlock: huge + 3n,
    snapshot: snapshot(huge + 5n), originalCanonical: true, netWei: -7n,
    cost: completeCost(original.grossDeltaWei + 7n, snapshot(huge + 5n).hash),
    execution: { ...original.execution,
      gas: { ...original.execution.gas, sourceBlockHash: snapshot(huge + 5n).hash },
      provenance: { origin: snapshot(huge + 5n) } },
    recordedAt: later, outcome: 'below_margin', qualifies: false,
  };
  const fork = {
    ...base('fork_simulated', 'revert'), quoteId: original.id, snapshot: original.snapshot,
    routeKey: original.routeKey, firstPool: original.firstPool, secondPool: original.secondPool,
    amountInWei: huge, status: 'reverted', initialWethWei: 0n, afterRepayWethWei: null,
    deltaWethWei: null, gas: null, cost: null, error: 'repayment reverted',
  };
  const loss = {
    ...fork, id: 'loss', status: 'repaid', initialWethWei: 15n, afterRepayWethWei: 8n,
    deltaWethWei: -7n, error: null,
  };
  const report = await buildReport([
    original, duplicate, recheck,
    { ...recheck, id: 'retry', originalQuoteId: duplicate.id },
    fork, fork, loss,
    { ...base('realized_live', 'live'), tradeCount: 5, realizedProfitWei: huge },
  ]);
  assert.deepEqual(report.rechecks, [recheck]);
  assert.equal(report.rechecks[0].targetBlock, huge + 3n);
  assert.equal(report.rechecks[0].snapshot.number, huge + 5n);
  assert.deepEqual(report.forkSimulations, [loss, fork]);
  assert.equal(report.realizedTradeCount, 0);
  assert.equal(report.realizedProfitWei, 0n);
  const rows = csvRows(renderCsv(report));
  assert.equal(rows.find(row => row.id === 'check').net_wei, '-7');
  assert.equal(rows.find(row => row.id === 'check').status, 'below_margin');
  assert.equal(rows.find(row => row.id === 'loss').fork_delta_weth_wei, '-7');
  assert.equal(rows.find(row => row.id === 'revert').status, 'reverted');
  assert.equal(rows.find(row => row.id === 'revert').net_wei, '');
});

test('counts unique runs and stores priced spend separately from unpriced attempts', async () => {
  const run = (id, rpcAttempts, rpcSpendNanoUsd) => ({
    ...base('run', id), runId: id, rpcAttempts, rpcSpendNanoUsd,
    command: 'scan', status: 'ok', startedAt: day, finishedAt: day,
    snapshot: null, quoteCount: 0, qualifiedCount: 0, recheckCount: 0, forkSimulationCount: 0, errors: [],
  });
  const report = await buildReport([
    run('1', 9, huge.toString()), run('1', 9, huge.toString()),
    run('2', 5, 13n), run('3', 4, null), run('4', 1, 0n),
  ]);
  assert.equal(report.runCount, 4);
  assert.equal(report.rpcAttempts, 19);
  assert.equal(report.rpcSpendNanoUsd, huge + 13n);
  assert.equal(report.unpricedRunCount, 1);
  assert.equal(report.qualifyingAlternatives.length, 0);
  assert.equal((await buildReport([run('3', 4, null)])).rpcSpendNanoUsd, null);
  assert.equal((await buildReport([run('4', 1, 0n)])).rpcSpendNanoUsd, 0n);
});

test('integrates the real store reader, preserving decimal fields and final corruption stats', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'flashscan-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openStore(dir, { runId: 'session', now: () => new Date(day) });
  const { recordedAt, ...record } = quote('stored', 1, 2, { netWei: huge + 1n });
  const stored = store.append('quote', record);
  assert.equal(stored.netWei, (huge + 1n).toString());
  await appendFile(join(dir, 'quote-2026-12-01.jsonl'), '{bad}\n{"cut":');
  const reader = store.read();
  const report = await buildReport(reader);
  assert.equal(report.quoteCount, 1);
  assert.equal(report.quotes[0].firstQuote.amountOut, huge + 5n);
  assert.equal(report.quotes[0].snapshot.number, huge);
  assert.equal(report.qualifyingAlternatives[0].netWei, huge + 1n);
  assert.equal(report.coverage.quotes.firstRecordedAt, recordedAt);
  assert.deepEqual(report.readStats, {
    records: 1, files: 1, truncated: 1, malformed: 1,
    skipped: [
      { file: 'quote-2026-12-01.jsonl', line: 2, reason: 'malformed' },
      { file: 'quote-2026-12-01.jsonl', line: 3, reason: 'truncated' },
    ],
  });
  assert.notEqual(report.readStats, reader.stats);
});

test('renders complete CSV including escaped values, exact integers, blanks and empty observation', async () => {
  const empty = await buildReport([]);
  assert.equal(empty.quoteCount, 0);
  assert.equal(empty.coverage.quotes.firstBlock, null);
  assert.equal(empty.coverage.journal.lastRecordedAt, null);
  assert.equal(empty.readStats, null);
  assert.deepEqual(csvRows(renderCsv(empty)).map(row => row.kind), ['realized_live']);
  assert.equal(csvRows(renderCsv(empty))[0].rpc_spend_nano_usd, '');

  const observation = quote('q,"one"\nnext', 1, 2, { routeKey: '1234', netWei: huge + 1n });
  const report = await buildReport([observation]);
  const csv = renderCsv(report);
  assert.match(csv, /"q,""one""\nnext"/);
  const rows = csvRows(csv);
  assert.equal(rows[0].id, observation.id);
  assert.equal(rows[0].net_wei, String(huge + 1n));
  assert.equal(rows[0].status, 'selected');
  assert.equal(rows[0].total_cost_wei, '3');
  assert.equal(rows[1].kind, 'realized_live');
});

test('rejects contradictory gross, net and cost while preserving every deduplicated CSV quote', async () => {
  const valid = quote('selected', 1, 2, { snapshot: snapshot(huge + 1n) });
  const loss = quote('loss', 3, 4, {
    secondQuote: { amountOut: huge - 1n }, netWei: null, cost: null,
    qualifies: false, error: 'Gross WETH delta is nonpositive',
  });
  const unknown = quote('unknown', 5, 6, {
    netWei: null, cost: null, qualifies: false, error: 'Execution cost is incomplete',
  });
  const grossMismatch = quote('bad-gross', 7, 8, { grossDeltaWei: huge + 5n });
  const zeroCost = {
    ...completeCost(3n, snapshot(huge + 2n).hash),
    baseFeePerGasWei: 0n, priorityFeePerGasWei: 0n, l2BaseFeeWei: 0n,
    l2PriorityFeeWei: 0n, l1FeeWei: 0n, l1FeeWithMarginWei: 0n,
    operatorFeeWei: 0n, totalCostWei: 0n,
  };
  const negativeGrossPositiveNet = quote('bad-net', 9, 10, {
    snapshot: snapshot(huge + 2n), secondQuote: { amountOut: huge - 1n },
    grossDeltaWei: -1n, netWei: 1n, cost: zeroCost,
  });
  const missingComponent = quote('missing-fee', 11, 12, {
    cost: { ...completeCost(4n, snapshot(huge).hash), l1FeeWithMarginWei: null },
  });
  const badTotal = quote('bad-total', 13, 14, {
    cost: { ...completeCost(4n, snapshot(huge).hash), totalCostWei: 0n },
  });
  const report = await buildReport([valid, loss, unknown, grossMismatch,
    negativeGrossPositiveNet, missingComponent, badTotal]);
  assert.deepEqual(report.qualifyingAlternatives.map(row => row.id), ['selected']);
  assert.equal(report.incompleteQuotes.some(row => row.quoteId === 'loss'), false);
  assert.deepEqual(report.rejectedQuotes.find(row => row.quoteId === 'bad-gross').reasons, ['gross_mismatch']);
  assert(report.rejectedQuotes.find(row => row.quoteId === 'bad-net').reasons.includes('net_mismatch'));
  assert(report.rejectedQuotes.find(row => row.quoteId === 'bad-total').reasons.includes('total_cost_mismatch'));
  const rows = csvRows(renderCsv(report));
  assert.equal(rows.filter(row => row.kind === 'quote').length, 7);
  assert.equal(rows.find(row => row.id === 'selected').status, 'selected');
  assert.equal(rows.find(row => row.id === 'selected').selected, 'true');
  assert.equal(rows.find(row => row.id === 'selected').qualifies, 'true');
  assert.equal(rows.find(row => row.id === 'bad-net').reported_qualifies, 'true');
  assert.equal(rows.find(row => row.id === 'bad-net').qualifies, 'false');
  assert.equal(rows.find(row => row.id === 'loss').status, 'loss');
  assert.equal(rows.find(row => row.id === 'loss').total_cost_wei, '');
  assert.equal(rows.find(row => row.id === 'unknown').status, 'incomplete');
  assert.match(rows.find(row => row.id === 'unknown').missing_cost, /cost_unavailable/);
  assert.equal(rows.find(row => row.id === 'bad-gross').status, 'invalid');
  assert.match(rows.find(row => row.id === 'bad-net').validation_errors, /net_mismatch/);
  assert.match(rows.find(row => row.id === 'missing-fee').missing_cost, /l1FeeWithMarginWei/);
});

test('an orphan recheck against a quote alias excludes the snapshot even after recheck deduplication', async () => {
  const original = quote('original', 1, 2);
  const alias = { ...original, id: 'later-alias', recordedAt: later,
    snapshot: { ...original.snapshot, hash: `0x${original.snapshot.hash.slice(2).toUpperCase()}` } };
  const independent = quote('other-pools-same-snapshot', 3, 4);
  const laterSnapshot = snapshot(huge + 3n);
  const firstRecheck = { ...original, ...base('delayed_recheck', 'first-check'),
    originalQuoteId: original.id, originalSnapshot: original.snapshot, offsetBlocks: 1,
    targetBlock: huge + 1n, snapshot: laterSnapshot, originalCanonical: true,
    outcome: 'qualified', recordedAt: day };
  const orphanAlias = { ...firstRecheck, id: 'orphan-alias', originalQuoteId: alias.id,
    originalCanonical: false, outcome: 'orphaned', recordedAt: later };
  const report = await buildReport([original, alias, independent, firstRecheck, orphanAlias]);
  assert.equal(report.quoteCount, 2);
  assert.equal(report.rechecks.length, 1);
  assert.deepEqual(report.orphanedSnapshotHashes, [original.snapshot.hash]);
  assert.equal(report.qualifyingAlternatives.length, 0);
  assert.equal(report.unobservedRechecks.length, 0);
  assert(report.rejectedQuotes.every(row => row.reasons.includes('original_block_orphaned')));
  const rows = csvRows(renderCsv(report));
  assert.equal(rows.filter(row => row.kind === 'quote').length, 2);
  assert(rows.filter(row => row.kind === 'quote').every(row => row.canonicality === 'orphaned' && row.selected === 'false'));
});

test('CSV coverage and RPC spend distinguish priced and unpriced attempts without estimating missing prices', async () => {
  const run = (id, rpcAttempts, rpcSpendNanoUsd) => ({
    ...base('run', id), runId: id, command: 'scan', rpcAttempts, rpcSpendNanoUsd,
    snapshot: null, status: 'ok', quoteCount: 0, errors: [],
  });
  const q = quote('observed', 1, 2);
  const report = await buildReport([q, run('priced', 4, 10n), run('unpriced', 3, null)]);
  const summary = csvRows(renderCsv(report)).at(-1);
  assert.equal(summary.kind, 'realized_live');
  assert.equal(summary.net_wei, '0');
  assert.equal(summary.coverage_distinct_block_count, '1');
  assert.equal(summary.coverage_first_recorded_at, day);
  assert.equal(summary.rpc_attempts, '7');
  assert.equal(summary.rpc_priced_attempts, '4');
  assert.equal(summary.rpc_unpriced_attempts, '3');
  assert.equal(summary.rpc_spend_nano_usd, '10');
  assert.equal(summary.rpc_unpriced_run_count, '1');
  assert.equal((await buildReport([run('unpriced', 3, null)])).rpcSpendNanoUsd, null);
});

test('rejects unsafe numeric input rather than reporting a rounded value', async () => {
  await assert.rejects(buildReport([quote('unsafe', 1, 2, { netWei: Number(huge) })]), /not an exact integer/);
});
