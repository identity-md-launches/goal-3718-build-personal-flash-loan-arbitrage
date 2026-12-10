import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { rm } from 'node:fs/promises';
import test from 'node:test';
import example from '../../config/config.example.json' with { type: 'json' };
import defaultRegistry from '../../src/registry/base.json' with { type: 'json' };
import uniswapEvidence from '../../evidence/uniswap-v3.json' with { type: 'json' };
import { acquireWriterLock, main } from '../../src/cli.mjs';
import { makeExecutionInputsProvider } from '../../src/execution.mjs';
import { createClient } from '../../src/rpc/index.mjs';
import { loadRegistry } from '../../src/registry/index.mjs';
import { openStore, readJournal } from '../../src/store/index.mjs';
import { decodeCall, selector } from '../../src/codec/index.mjs';
import { hash, transport } from './rpc-fixture.mjs';

async function workspace(t, source = defaultRegistry) {
  const scratch = resolve('test/scratch');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'wire-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = join(dir, 'custom-data');
  const customRegistry = join(dir, 'custom-registry.json');
  writeFileSync(customRegistry, JSON.stringify(source));
  const fixture = transport(await loadRegistry(customRegistry));
  const config = { ...example, rpcUrl: 'https://fixture.invalid/fixture-secret?token=fixture-token',
    dataDirectory: 'custom-data', registryPath: 'custom-registry.json' };
  const store = openStore(data, { runId: 'fixture-import', now: () => new Date(fixture.now()) });
  let clients = 0;
  async function invoke(command, { overrides, flags = [], factory, exit = 0 } = {}) {
    writeFileSync(join(dir, 'local.json'), JSON.stringify({ ...config, ...overrides }));
    let out = '', err = '';
    const code = await main([command, '--config', 'local.json', ...flags], {
      cwd: dir, env: {}, now: () => new Date(fixture.now()),
      stdout: { write: value => { out += value; } }, stderr: { write: value => { err += value; } },
      modules: {
        createClient: options => {
          clients++;
          return createClient({ ...options, fetch: fixture.fetch, now: fixture.now, sleep: fixture.sleep });
        },
        makeExecutionInputsProvider: factory ?? (args => makeExecutionInputsProvider(args, fixture.executionDependencies)),
      },
    });
    assert.ifError(fixture.error);
    assert.equal(code, exit, out + err);
    assert.doesNotMatch(out + err, /fixture-secret|fixture-token|fixture\.invalid/);
    return out ? JSON.parse(out) : null;
  }
  return { data, dir, store, fixture, invoke, clientCount: () => clients };
}

function duplicate(store, quote) {
  const { schemaVersion, time, runId, kind, ...body } = quote;
  store.append(kind, { ...body, id: 'duplicate-fixture', recordedAt: '2026-12-10T10:00:09.000Z' });
}

test('OFFLINE production CLI lifecycle with priced/unpriced attempts, restart, delayed checks and damaged journal', async t => {
  const source = structuredClone(defaultRegistry);
  source.pools = [source.pools[0], source.pools[2]];
  const { data, dir, store, fixture, invoke, clientCount } = await workspace(t, source);
  const overrides = { loanSizesWeth: ['0.1'], rpcUsdPerRequest: '0.000000003' };
  fixture.head(100);
  const preflight = await invoke('preflight', { overrides });
  assert.equal(preflight.ready, true);
  assert.equal(preflight.rpcChainId, '8453');
  assert.equal(preflight.checks.filter(check => check.status !== 'ok')[0].name, 'executionCost');
  const scanStart = fixture.requests.length;

  fixture.mode = 'gain';
  const scan = await invoke('scan', { overrides, flags: ['--once'] });
  assert.equal(scan.qualifiedCount, 2);
  const [quote] = await Array.fromAsync(store.read({ kind: 'quote' }));
  assert.equal(quote.execution.gas.gasUsed, '200001');
  assert.equal(quote.execution.tx.data, quote.cost.txEnvelope.data);
  assert.equal(quote.execution.provenance.origin.hash, hash(100));
  assert.equal(quote.execution.provenance.simulationBlock.hash, hash(100));
  assert.equal(quote.execution.provenance.simulationBlock.transactions, undefined);
  assert(quote.cost.serializedTxBytes > 0);
  assert.equal(quote.cost.l1FeeMethod, 'getL1FeeUpperBound(uint256)');
  assert.equal(quote.cost.l1FeeInputBytes, quote.cost.serializedTxBytes);
  assert.equal(quote.cost.l1FeeOracleSignatureBytes, 68);
  assert.equal(quote.cost.l1FeeSignedSizeBoundBytes, quote.cost.serializedTxBytes + 68);
  const l1Calls = fixture.requests.slice(scanStart).filter(({ method, params }) => method === 'eth_call' &&
    params[0].data.startsWith(selector(quote.cost.l1FeeMethod)));
  assert.equal(l1Calls.length, 2);
  assert.deepEqual(decodeCall(quote.cost.l1FeeMethod, l1Calls[0].params[0].data),
    [BigInt(quote.cost.serializedTxBytes)]);
  assert.deepEqual(l1Calls[0].params[1], { blockHash: hash(100), requireCanonical: true });
  assert.equal(quote.cost.loanFeeWei, '0');
  assert.equal(quote.cost.l1FeeWithMarginWei, '50');
  assert.equal(quote.cost.operatorFeeWei, '8');
  assert.equal(quote.cost.totalCostWei, String(240002n * (7n + 1_000_000n) + 50n + 8n));
  assert.equal(BigInt(quote.netWei), BigInt(quote.secondQuote.amountOut) -
    BigInt(quote.amountInWei) - BigInt(quote.cost.totalCostWei));
  const [restored] = await Array.fromAsync(readJournal(store, { kind: 'quote' }));
  assert.equal(restored.cost.calldataGasFloor, BigInt(quote.cost.calldataGasFloor));
  assert.equal(restored.cost.configuredPriorityFeePerGasWei, 1_000_000n);
  assert.equal(restored.cost.priorityFeePerGasWei, 1_000_000n);
  assert.equal(restored.cost.txEnvelope.chainId, 8453n);
  assert.equal(restored.execution.tx.chainId, 8453n);
  assert.equal(restored.execution.provenance.afterRepayWethWei, restored.grossDeltaWei);
  duplicate(store, quote);

  const same = await invoke('scan', { overrides });
  assert.equal(same.quoteCount, 0);
  assert.equal(same.recheckCount, 0);

  fixture.head(104);
  fixture.missingArtifact = true;
  const later = await invoke('scan', { overrides: { ...overrides, rpcUsdPerRequest: null } });
  assert.equal(later.recheckCount, 2);
  assert.equal(later.qualifiedCount, 0);
  const sameLater = await invoke('scan', { overrides });
  assert.equal(sameLater.recheckCount, 0);

  fixture.head(106);
  fixture.blocks.set('0x64', { ...fixture.blocks.get('0x64'), hash: hash(999) });
  const reorg = await invoke('scan', { overrides });
  assert.equal(reorg.recheckCount, 2);
  assert.equal(reorg.qualifiedCount, 0);

  appendFileSync(join(data, 'quote-2026-12-10.jsonl'), 'not JSON\n');
  const { kind, ...bad } = quote;
  appendFileSync(join(data, 'quote-2026-12-10.jsonl'),
    JSON.stringify({ kind, ...bad, amountInWei: '0.5' }) + '\n{"partial"');
  const beforeReport = clientCount();
  const report = await invoke('report', { overrides, flags: ['--csv', 'result.csv'] });
  assert.equal(clientCount(), beforeReport);
  assert.equal(report.readStats.malformed, 2);
  assert.equal(report.readStats.truncated, 1);
  assert.equal(report.duplicateQuoteCount, 1);
  assert.equal(report.coverage.scans.distinctBlockCount, 3);
  assert.equal(report.qualifyingAlternatives.length, 0);
  assert.deepEqual(report.orphanedSnapshotHashes, [hash(100)]);
  assert.equal(report.realizedProfitWei, '0');
  assert.equal(report.realizedTradeCount, 0);
  assert.equal(report.rechecks.length, 4);
  assert.deepEqual(report.unobservedRechecks, []);
  const observations = report.rechecks.filter(row => row.originalQuoteId === quote.id);
  assert.deepEqual(observations.map(row => [row.targetBlock, row.snapshot.number, row.outcome]), [
    ['101', '104', 'incomplete'], ['103', '106', 'orphaned'],
  ]);
  assert.deepEqual(observations[0].execution.missing, ['execution:artifact-unavailable']);
  assert(observations[0].cost.missing.includes('execution:artifact-unavailable'));
  assert.equal(observations[0].netWei, null);
  assert.equal(report.unpricedRunCount, 1);
  assert.equal(report.rpcAttempts, fixture.requests.length);
  assert.equal(report.rpcSpendNanoUsd, String(BigInt(report.rpcAttempts - later.rpcAttempts) * 3n));
  const runs = await Array.fromAsync(store.read({ kind: 'run' }));
  assert.equal(runs.length, 7);
  assert.equal(new Set(runs.map(row => row.runId)).size, 7);
  assert(runs.every(row => row.id === row.runId && row.schemaVersion === 1 && row.time));
  const [header, ...rows] = readFileSync(join(dir, 'result.csv'), 'utf8').trimEnd().split(/\r?\n/);
  const columns = header.split(',');
  const field = (row, name) => row[columns.indexOf(name)];
  const fields = rows.map(row => Array.from(row.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^",]*)/g), match => match[1]));
  const recheckStatuses = fields.filter(row => field(row, 'kind') === 'delayed_recheck')
    .map(row => field(row, 'status'));
  assert(recheckStatuses.includes('incomplete'));
  assert(recheckStatuses.includes('orphaned'));
  const realized = fields.find(row => field(row, 'kind') === 'realized_live');
  assert.equal(field(realized, 'net_wei'), '0');
  assert.equal(field(realized, 'status'), 'no_live_trades');
});

test('OFFLINE preflight requires the pricing oracle bound at the canonical snapshot', async t => {
  const { fixture, invoke } = await workspace(t);
  fixture.head(100);
  fixture.badUpperBound = true;
  const result = await invoke('preflight', { exit: 1 });
  const check = name => result.checks.find(row => row.name === name);
  assert.equal(result.ready, false);
  assert.equal(check('feeOracle.l1Fee').status, 'ok');
  assert.equal(check('feeOracle.l1FeeUpperBound').status, 'unavailable');
  assert.match(check('executionCost').detail, /Costing cannot be complete.*getL1FeeUpperBound/);
  const [aggregate] = fixture.requests.filter(({ method, params }) => method === 'eth_call' &&
    params[0].data.startsWith(selector('aggregate3((address,bool,bytes)[])')));
  const [reads] = decodeCall('aggregate3((address,bool,bytes)[])', aggregate.params[0].data);
  const signature = 'getL1FeeUpperBound(uint256)';
  const [oracle, , data] = reads.find(([, , calldata]) => calldata.startsWith(selector(signature)));
  assert.equal(oracle.toLowerCase(), defaultRegistry.feeOracle.address.toLowerCase());
  assert.deepEqual(decodeCall(signature, data), [600n]);
  assert.deepEqual(aggregate.params[1], { blockHash: hash(100), requireCanonical: true });
});

test('OFFLINE fee failures stay unpriced through new quotes and delayed rechecks', async t => {
  const source = structuredClone(defaultRegistry);
  source.pools = [source.pools[0], source.pools[2]];
  const { fixture, invoke, store } = await workspace(t, source);
  const overrides = { loanSizesWeth: ['0.1'], requestsPerSecond: 100 };
  fixture.head(100);
  fixture.mode = 'gain';
  assert.equal((await invoke('scan', { overrides })).qualifiedCount, 2);
  for (const [height, failure, missing] of [
    [101, 'badUpperBound', 'l1FeeWei'], [103, 'badOperator', 'operatorFeeWei'],
  ]) {
    fixture.head(height);
    fixture[failure] = true;
    const result = await invoke('scan', { overrides });
    fixture[failure] = false;
    assert.equal(result.status, 'partial');
    assert.equal(result.qualifiedCount, 0);
    assert.equal(result.recheckCount, 2);
    const records = (await Array.fromAsync(readJournal(store)))
      .filter(row => ['quote', 'delayed_recheck'].includes(row.kind) && row.snapshot.number === BigInt(height));
    assert.deepEqual(records.map(row => row.kind).sort(), ['delayed_recheck', 'delayed_recheck', 'quote', 'quote']);
    for (const row of records) {
      assert.equal(row.cost.incomplete, true);
      assert.deepEqual(row.cost.missing, [missing]);
      assert.equal(row.cost.totalCostWei, null);
      assert.equal(row.netWei, null);
      assert.equal(row.qualifies, false);
      assert.equal(row.execution.provenance.origin.hash, hash(height));
      assert.equal(row.execution.provenance.afterRepayWethWei, row.grossDeltaWei);
      if (row.kind === 'delayed_recheck') assert.equal(row.outcome, 'incomplete');
    }
  }
});

test('OFFLINE default four-pool scan completes at default rate and freshness with no opportunities', async t => {
  const { fixture, invoke } = await workspace(t);
  fixture.head(200);
  const start = fixture.now();
  const result = await invoke('scan', { flags: ['--once'] });
  assert.equal(result.quoteCount, 12);
  assert.equal(result.qualifiedCount, 0);
  assert.equal(result.rpcAttempts, 32);
  assert.equal(fixture.now() - start, 7000);
  assert.equal(fixture.requests.filter(item => item.method === 'eth_chainId').length, 1);
  const report = await invoke('report');
  assert.equal(report.coverage.scans.distinctBlockCount, 1);
  assert.equal(report.rejectedQuotes.length, 12);
  assert(report.rejectedQuotes.every(quote => quote.reasons.includes('Gross WETH delta is nonpositive')));
  assert.equal(report.unpricedRunCount, 1);
});

test('OFFLINE report groups otherwise disjoint qualifying routes through nonqualifying overlapping pools', async t => {
  const source = structuredClone(defaultRegistry);
  source.pools = [source.pools[0], source.pools[2], ...uniswapEvidence.pools.filter(pool => [500, 100].includes(pool.fee) &&
    pool.token1.toLowerCase() === source.tokens.USDC.address).map(pool => ({
    address: pool.address, venue: 'uniswapV3', fee: pool.fee, token0: pool.token0, token1: pool.token1,
    evidenceRefs: ['evidence/uniswap-v3.json'],
  }))];
  const { fixture, invoke } = await workspace(t, source);
  fixture.head(200);
  fixture.mode = 'gain';
  fixture.positivePair = (a, b) => (a === 3000n && b === 100n) || (a === 100n && b === 500n);
  const result = await invoke('scan', { overrides: { loanSizesWeth: ['0.1'], requestsPerSecond: 100 } });
  assert(result.qualifiedCount >= 2);
  const report = await invoke('report');
  assert.equal(report.qualifyingAlternatives.length, 1);
  const qualified = report.quotes.filter(row => row.qualifies);
  assert(qualified.some(a => qualified.some(b => new Set([a.firstPool, a.secondPool, b.firstPool, b.secondPool]).size === 4)));
  assert.equal(new Set(report.quotes.map(row => row.exclusiveGroupId)).size, 1);
  assert.equal(report.unobservedRechecks.length, result.qualifiedCount * 3);
});

test('OFFLINE rechecks respect a shared RPC cap and reserve the final read', async t => {
  const { fixture, invoke } = await workspace(t);
  const overrides = { loanSizesWeth: ['0.1'], requestsPerSecond: 100 };
  fixture.head(300);
  fixture.mode = 'gain';
  const initial = await invoke('scan', { overrides });
  assert.equal(initial.qualifiedCount, 4);
  fixture.head(301);
  const start = fixture.requests.length;
  const later = await invoke('scan', { overrides: { ...overrides, maxRequestsPerRun: 15, maxAttempts: 2 } });
  assert.equal(later.status, 'partial');
  assert(later.recheckCount > 0);
  assert(later.recheckCount < initial.qualifiedCount);
  assert.equal(later.rpcAttempts, fixture.requests.length - start);
  assert(later.rpcAttempts <= 15);
  assert.deepEqual(fixture.requests.at(-1), { method: 'eth_getBlockByNumber', params: ['0x12d', false] });
  const report = await invoke('report');
  assert(report.unobservedRechecks.some(row => row.targetBlock === '301'));
  assert(report.rechecks.some(row => row.outcome === 'incomplete'));
});

test('OFFLINE pinned call rejection is redacted, writer lock excludes a concurrent invocation', async t => {
  const { data, fixture, invoke, clientCount } = await workspace(t);
  const unlock = acquireWriterLock(data);
  try {
    assert.equal(await invoke('scan', { exit: 1 }), null);
    assert.equal(clientCount(), 0);
  } finally { unlock(); }
  fixture.head(200);
  fixture.rejectHash = true;
  const result = await invoke('scan', { exit: 1 });
  assert.equal(result.quoteCount, 0);
  assert.deepEqual(result.errors, ['eth_call failed: canonical block-hash reads unsupported']);
  const report = await invoke('report');
  assert.deepEqual(report.scanRuns[0].errors, result.errors);
});

test('OFFLINE final exact-height checks discard a reorg or aged-out snapshot before writing quotes', async t => {
  const { fixture, invoke, store } = await workspace(t);
  const overrides = { requestsPerSecond: 100 };
  for (const failure of ['reorg', 'stale']) {
    fixture.head(400);
    fixture.numericHeader = () => {
      if (failure === 'reorg') return { ...fixture.current, hash: hash(777) };
      fixture.sleep(30_001);
      return fixture.current;
    };
    const scan = await invoke('scan', { overrides, exit: 1 });
    assert.equal(scan.snapshot, null);
    assert.equal(scan.quoteCount, 0);
    assert.match(scan.errors.join(' '), failure === 'reorg' ? /canonical/ : /stale/);
    assert.equal((await Array.fromAsync(store.read({ kind: 'quote' }))).length, 0);
  }
});

test('OFFLINE an unserved head is reacquired once within the same budget and never mixed into quotes', async t => {
  const { fixture, invoke, store } = await workspace(t);
  fixture.head(500);
  fixture.missingStateOnce = true;
  const scan = await invoke('scan', { flags: ['--once'] });
  assert.equal(scan.quoteCount, 12);
  assert.equal(scan.snapshot.hash, hash(501));
  assert.equal(scan.rpcAttempts, 34);
  const calls = fixture.requests.filter(call => call.method === 'eth_call');
  assert.equal(calls[0].params[1].blockHash, hash(500));
  assert(calls.slice(1).every(call => call.params[1].blockHash === hash(501)));
  const rows = await Array.fromAsync(store.read({ kind: 'quote' }));
  assert(rows.every(row => row.snapshot.hash === hash(501)));
});
