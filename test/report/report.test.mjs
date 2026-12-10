import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildReport, renderCsv } from '../../src/report.mjs';
import { openStore } from '../../src/store/index.mjs';

// Synthetic journal fixtures for the scan, cost and fork module interfaces.
const day = '2026-12-01T12:00:00.000Z';
const later = '2026-12-03T12:00:00.000Z';
const huge = 90071992547409930n;
const address = (index) => `0x${index.toString(16).padStart(40, '0')}`;
const snapshot = (number, hashNumber = number) => ({
  number, hash: `0x${hashNumber.toString(16).padStart(64, '0')}`,
  timestamp: 1796126400n, baseFeePerGas: 100n,
});

const base = (kind, id) => ({ kind, id, schemaVersion: 1, chainId: 8453, runId: 'session', recordedAt: day });
const quote = (id, first, second, overrides = {}) => ({
  ...base('quote', id),
  snapshot: snapshot(huge),
  firstPool: address(first),
  secondPool: address(second),
  intermediateToken: address(12),
  routeKey: `8453:${first}:${second}`,
  amountInWei: huge,
  lenderLiquidityWei: huge * 10n,
  firstQuote: { amountOut: huge + 5n, sqrtPriceX96After: 1n, initializedTicksCrossed: 0, quoterGasEstimate: 42n },
  secondQuote: { amountOut: huge * 2n + 4n, sqrtPriceX96After: 1n, initializedTicksCrossed: 0, quoterGasEstimate: 45n },
  grossDeltaWei: huge + 4n,
  netWei: huge,
  cost: { incomplete: false, totalCostWei: 4n, missing: [] },
  minNetMarginWei: 1n,
  qualifies: true,
  error: null,
  exclusiveGroupId: id,
  recheckBlockOffsets: [1, 3, 10],
  ...overrides,
});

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
  assert.deepEqual(report.incompleteQuotes, [
    { quoteId: 'inconsistent', reasons: ['operator_fee'] },
    { quoteId: 'unknown', reasons: ['cost_unavailable', 'quote timeout'] },
  ]);
});

test('preserves later rechecks and local fork losses or reverts while keeping live profit zero', async () => {
  const original = quote('original', 1, 2);
  const duplicate = { ...original, id: 'restart', recordedAt: later };
  const recheck = {
    ...original, ...base('delayed_recheck', 'check'), originalQuoteId: original.id,
    originalSnapshot: original.snapshot, offsetBlocks: 3, targetBlock: huge + 3n,
    snapshot: snapshot(huge + 5n), originalCanonical: true, netWei: -7n,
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
  assert.match(renderCsv(report), /,-7,below_margin\r\n/);
  assert.match(renderCsv(report), /,,,reverted\r\n/);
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

test('renders documented CSV including escaped values, exact integers, blanks and empty observation', async () => {
  const header = 'kind,id,block_number,block_hash,route_key,amount_in_wei,gross_delta_wei,net_wei,status\r\n';
  const live = 'realized_live,,,,,,,0,no_live_trades\r\n';
  const empty = await buildReport([]);
  assert.equal(empty.quoteCount, 0);
  assert.equal(empty.coverage.quotes.firstBlock, null);
  assert.equal(empty.coverage.journal.lastRecordedAt, null);
  assert.equal(empty.readStats, null);
  assert.equal(renderCsv(empty), header + live);

  const observation = quote('q,"one"\nnext', 1, 2, { routeKey: '1234', netWei: huge + 1n });
  const report = await buildReport([observation]);
  assert.equal(renderCsv(report), header +
    `quote,"q,""one""\nnext",${huge},${observation.snapshot.hash},1234,${huge},${huge + 4n},${huge + 1n},qualified\r\n` +
    live);
});

test('rejects unsafe numeric input rather than reporting a rounded value', async () => {
  await assert.rejects(buildReport([quote('unsafe', 1, 2, { netWei: Number(huge) })]), /not an exact integer/);
});
