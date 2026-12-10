import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const rows = kind => read(`journal/${kind}-2026-12-10.jsonl`).trim().split('\n').map(JSON.parse);
const [preflight] = rows('preflight');
const quotes = rows('quote');
const runs = rows('run');
const forks = rows('fork_simulated');
const scans = runs.filter(row => row.command === 'scan');
const finalReport = JSON.parse(read('logs/report-complete.log'));

assert.equal(preflight.rpcChainId, '8453');
assert.equal(preflight.ready, true);
assert.equal(preflight.checks.filter(check => check.status === 'ok').length, 48);
assert.equal(scans.length, 2);
assert(BigInt(scans[0].snapshot.number) > BigInt(preflight.snapshot.number));
assert(BigInt(scans[1].snapshot.number) > BigInt(scans[0].snapshot.number));
assert.equal(new Set([preflight, ...scans].map(row => row.snapshot.hash)).size, 3);
assert.equal(quotes.length, 24);
assert.equal(new Set(quotes.map(row => row.id)).size, 24);
for (const scan of scans) {
  const batch = quotes.filter(row => row.runId === scan.id);
  assert.equal(batch.length, 12);
  assert.equal(new Set(batch.map(row => row.routeKey)).size, 4);
  assert.deepEqual(new Set(batch.map(row => row.amountInWei)),
    new Set(['100000000000000000', '500000000000000000', '1000000000000000000']));
  for (const quote of batch) {
    assert.deepEqual(quote.snapshot, scan.snapshot);
    assert(BigInt(quote.firstQuote.amountOut) > 0n);
    assert(BigInt(quote.secondQuote.amountOut) > 0n);
    assert.equal(BigInt(quote.grossDeltaWei), BigInt(quote.secondQuote.amountOut) - BigInt(quote.amountInWei));
    assert(BigInt(quote.grossDeltaWei) < 0n);
    assert.equal(quote.qualifies, false);
    assert.equal(quote.cost, null);
    assert.equal(quote.netWei, null);
  }
}
assert.equal(runs.reduce((sum, row) => sum + row.recheckCount, 0), 0);
assert.deepEqual(forks.map(row => row.status), ['unavailable', 'reverted']);
for (const fork of forks) {
  const quote = quotes.find(row => row.id === fork.quoteId);
  assert(quote);
  assert.deepEqual(fork.snapshot, quote.snapshot);
  assert.equal(fork.afterRepayWethWei, null);
  assert.equal(fork.gas, null);
  assert.equal(fork.cost, null);
}
const reverted = forks[1];
const forkQuote = quotes.find(row => row.id === reverted.quoteId);
assert.equal(reverted.error, `Swap leg 2 returned ${forkQuote.secondQuote.amountOut} below minimum ${forkQuote.amountInWei}`);
assert.deepEqual(runs.map(row => row.rpcAttempts), [18, 32, 32, 0, 11, 0, 113, 0]);
assert.equal(finalReport.rpcAttempts, 206);
assert.equal(finalReport.quoteCount, 24);
const csv = read('report.csv').trim().split(/\r?\n/);
assert.equal(csv.length, 4);
assert.equal(csv[3], 'realized_live,,,,,,,0,no_live_trades');
console.log('Verified 24 gross-negative quotes, zero eligible rechecks, two fork outcomes, 206 RPC attempts and zero realized live profit.');
