import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, closeSync, statSync, fstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createClient } from './rpc/index.mjs';
import { openStore, restoreBigInts } from './store/index.mjs';
import { loadSettings, SettingsError } from './settings.mjs';
import { runPreflight } from './preflight.mjs';

const USAGE = 'Usage: flashscan preflight|scan|report|fork-test [--config path] [--once] [--csv path] [--quote-id id]';
const BIGINT_FIELDS = [
  'rpcChainId', 'lenderLiquidityWei', 'rpcSpendNanoUsd', 'amountInWei', 'grossDeltaWei', 'netWei',
  'minNetMarginWei', 'targetBlock', 'initialWethWei', 'afterRepayWethWei', 'deltaWethWei',
  'snapshot.number', 'snapshot.timestamp', 'snapshot.baseFeePerGas',
  'originalSnapshot.number', 'originalSnapshot.timestamp', 'originalSnapshot.baseFeePerGas',
  'firstQuote.amountOut', 'firstQuote.sqrtPriceX96After', 'firstQuote.quoterGasEstimate',
  'secondQuote.amountOut', 'secondQuote.sqrtPriceX96After', 'secondQuote.quoterGasEstimate',
  'cost.loanFeeWei', 'cost.gasUsed', 'cost.gasWithMargin', 'cost.baseFeePerGasWei',
  'cost.priorityFeePerGasWei', 'cost.l2BaseFeeWei', 'cost.l2PriorityFeeWei',
  'cost.l1FeeWei', 'cost.l1FeeWithMarginWei', 'cost.operatorFeeWei', 'cost.totalCostWei',
  'cost.txEnvelope.nonce', 'cost.txEnvelope.gasLimit', 'cost.txEnvelope.maxFeePerGas',
  'cost.txEnvelope.maxPriorityFeePerGas', 'cost.txEnvelope.value', 'gas.gasUsed',
];

export class UsageError extends Error { constructor(message) { super(message); this.name = 'UsageError'; } }

export function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || !['preflight', 'scan', 'report', 'fork-test'].includes(argv[0])) throw new UsageError(USAGE);
  const command = argv[0], args = { command, configPath: 'config/config.example.json' }, seen = new Set();
  for (let i = 1; i < argv.length; i++) {
    const option = argv[i];
    if (seen.has(option)) throw new UsageError(`Repeated option. ${USAGE}`);
    seen.add(option);
    if (option === '--once' && command === 'scan') { args.once = true; continue; }
    if (option === '--config' || option === '--csv' && command === 'report' || option === '--quote-id' && command === 'fork-test') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new UsageError(`Missing value for ${option}. ${USAGE}`);
      if (option === '--config') args.configPath = value;
      if (option === '--csv') args.csvPath = value;
      if (option === '--quote-id') args.quoteId = value;
      continue;
    }
    throw new UsageError(`Unsupported option. ${USAGE}`);
  }
  if (command === 'fork-test' && !args.quoteId) throw new UsageError(`--quote-id is required. ${USAGE}`);
  return args;
}

/** Map every owner RPC limit explicitly. maxAttempts includes the first request. */
export function clientOptions(settings) {
  return {
    url: settings.rpcUrl, maxRps: settings.requestsPerSecond,
    maxConcurrent: settings.maxConcurrentRequests, timeoutMs: settings.requestTimeoutMs,
    maxRetries: settings.maxAttempts - 1, backoffBaseMs: settings.retryBaseDelayMs,
    backoffMaxMs: settings.retryMaxDelayMs, maxRequests: settings.maxRequestsPerRun,
  };
}

/** Preserve item-based rate limiting even when a peer requests a transport batch. */
export function paceBatchItems(client) {
  return { ...client, batch: async calls => Promise.all(calls.map(call => client.request(call.method, call.params ?? []))) };
}

/** An exclusive process lock. A dead owner's lock is removed and retried atomically. */
export function acquireWriterLock(directory) {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, '.flashscan.lock');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      const identity = fstatSync(fd);
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })); }
      finally { closeSync(fd); }
      return () => {
        try {
          const current = statSync(file);
          if (current.ino !== identity.ino || current.dev !== identity.dev) throw new Error('Data directory lock changed ownership before release.');
          unlinkSync(file);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner, oldStat;
      try { oldStat = statSync(file); owner = JSON.parse(readFileSync(file, 'utf8')); }
      catch { throw new Error('Data directory lock is unreadable; inspect the lock before restarting.'); }
      if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) throw new Error('Data directory lock has no valid owner PID; inspect the lock before restarting.');
      try { process.kill(owner.pid, 0); throw new Error(`Data directory is already in use by PID ${owner.pid}.`); }
      catch (probe) {
        if (probe.code === 'EPERM') throw new Error('Data directory is already in use by another process.');
        if (probe.code !== 'ESRCH') throw probe;
      }
      try {
        const current = statSync(file);
        if (current.ino !== oldStat.ino || current.dev !== oldStat.dev) continue;
        unlinkSync(file);
      } catch (remove) { if (remove.code !== 'ENOENT') throw remove; }
    }
  }
  throw new Error('Could not acquire the data directory lock after restart recovery.');
}

/** Remove the selected endpoint and credential fragments from diagnostics and records. */
export function makeRedactor(rpcUrl) {
  const secrets = new Set([rpcUrl]);
  let endpointHost = '';
  try {
    const url = new URL(rpcUrl);
    endpointHost = url.host.toLowerCase();
    for (const value of [url.username, url.password, ...url.pathname.split('/'), ...url.searchParams.values()]) {
      if (value && value.length >= 4) { secrets.add(value); try { secrets.add(decodeURIComponent(value)); } catch { /* malformed escape */ } }
    }
  } catch { /* settings has already validated the URL */ }
  const fragments = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
  const string = (value) => {
    let output = String(value);
    for (const fragment of fragments) output = output.replaceAll(fragment, '[REDACTED]');
    return output.replace(/https?:\/\/[^\s"'<>]+/g, (found) => {
      try { return new URL(found).host.toLowerCase() === endpointHost ? '[REDACTED RPC URL]' : found; }
      catch { return found; }
    });
  };
  const value = (input) => {
    if (typeof input === 'string') return string(input);
    if (Array.isArray(input)) return input.map(value);
    if (input && typeof input === 'object' && !(input instanceof Date)) return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, value(v)]));
    return input;
  };
  return { string, value };
}

function fromStore(record) { return restoreBigInts(record, BIGINT_FIELDS); }
function readRecords(store) { return (async function* () { for await (const record of store.read()) yield fromStore(record); })(); }
function appendLogical(store, kind, payload, redactor) {
  if (!payload || typeof payload !== 'object') throw new Error('Cannot append an empty record.');
  if (payload.kind !== undefined && payload.kind !== kind) throw new Error('Record kind conflicts with store kind.');
  if (payload.schemaVersion !== undefined && payload.schemaVersion !== 1) throw new Error('Record schemaVersion conflicts with store schema.');
  if (payload.runId !== undefined && payload.runId !== store.runId) throw new Error('Record runId conflicts with invocation.');
  const { kind: _kind, schemaVersion: _schema, runId: _runId, time: _time, ...body } = payload;
  return store.append(kind, redactor.value(body));
}
function emptyCounts() { return { quoteCount: 0, qualifiedCount: 0, recheckCount: 0, forkSimulationCount: 0 }; }
function isBaseChain(value) { try { return typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value) && BigInt(value) === 8453n; } catch { return false; } }
function shellQuote(value) { return `'${String(value).replaceAll("'", "'\\''")}'`; }
function forkReproduction(args) { return `node bin/flashscan.mjs fork-test --config ${shellQuote(args.configPath)} --quote-id ${shellQuote(args.quoteId)}`; }
function forkRecord(result, quote) {
  return {
    id: randomUUID(), chainId: 8453, recordedAt: new Date().toISOString(), quoteId: quote.id,
    snapshot: quote.snapshot, routeKey: quote.routeKey, firstPool: quote.firstPool,
    secondPool: quote.secondPool, amountInWei: quote.amountInWei,
    status: result.status, initialWethWei: result.initialWethWei,
    afterRepayWethWei: result.afterRepayWethWei, deltaWethWei: result.deltaWethWei,
    gas: result.gasUsed == null || result.gasSource == null ? null : {
      gasUsed: BigInt(result.gasUsed), source: result.gasSource,
      sourceBlockHash: quote.snapshot.hash,
    }, cost: result.cost ?? null, error: result.error ?? null,
  };
}
function forkFailure(quote, message) {
  return {
    schemaVersion: 1, chainId: 8453, blockNumber: quote?.snapshot?.number == null ? null : String(quote.snapshot.number),
    blockHash: quote?.snapshot?.hash ?? null, firstPool: quote?.firstPool ?? null,
    secondPool: quote?.secondPool ?? null, amountInWei: quote?.amountInWei == null ? null : String(quote.amountInWei),
    status: 'unavailable', initialWethWei: null, afterRepayWethWei: null,
    deltaWethWei: null, gasUsed: null, gasSource: null, error: message,
  };
}
function validateForkResult(result, quote) {
  if (!result || result.schemaVersion !== 1 || result.chainId !== 8453 ||
      !['repaid', 'reverted', 'unavailable'].includes(result.status) ||
      result.blockNumber !== String(quote.snapshot.number) ||
      result.blockHash?.toLowerCase() !== quote.snapshot.hash.toLowerCase() ||
      result.firstPool?.toLowerCase() !== quote.firstPool.toLowerCase() ||
      result.secondPool?.toLowerCase() !== quote.secondPool.toLowerCase() ||
      result.amountInWei !== String(quote.amountInWei)) throw new Error('Fork result does not match the selected canonical quote.');
  const decimal = x => typeof x === 'string' && /^(?:0|[1-9]\d*)$/.test(x);
  if (result.status === 'repaid') {
    if (!decimal(result.initialWethWei) || !decimal(result.afterRepayWethWei) ||
        typeof result.deltaWethWei !== 'string' || !/^-?(?:0|[1-9]\d*)$/.test(result.deltaWethWei) ||
        BigInt(result.afterRepayWethWei) - BigInt(result.initialWethWei) !== BigInt(result.deltaWethWei)) {
      throw new Error('Fork result has inconsistent WETH balance measurements.');
    }
  } else if (result.afterRepayWethWei != null || result.deltaWethWei != null) {
    throw new Error('Unsuccessful fork result cannot claim a final WETH balance.');
  }
}

/** Run one owner command. io.modules is a controlled offline injection seam for module interfaces. */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout, stderr = io.stderr ?? process.stderr;
  let args;
  try { args = parseArgs(argv); }
  catch (error) { stderr.write(`${error.message}\n`); return 2; }
  let settings;
  try { settings = await (io.modules?.loadSettings ?? loadSettings)({ configPath: args.configPath, env: io.env ?? process.env, cwd: io.cwd ?? process.cwd() }); }
  catch (error) { stderr.write(`${error instanceof SettingsError ? error.message : 'Settings could not be loaded.'}\n`); return 2; }
  const redact = makeRedactor(settings.rpcUrl);
  let unlock;
  try { unlock = acquireWriterLock(settings.dataDirectory); }
  catch (error) { stderr.write(`${redact.string(error.message)}\n`); return 1; }
  const startedAt = new Date().toISOString(), runId = randomUUID();
  let store, client, status = 'ok', exitCode = 0, snapshot = null, counts = emptyCounts(), errors = [];
  let registry;
  let forkOutput = null, quote = null, runAppended = false;
  const log = (message) => stderr.write(`${redact.string(message)}\n`);
  const json = (value) => stdout.write(`${JSON.stringify(redact.value(value), (_k, v) => typeof v === 'bigint' ? v.toString() : v)}\n`);
  try {
    store = (io.modules?.openStore ?? openStore)(settings.dataDirectory, { runId });
    const append = (record) => {
      if (record?.kind === 'run') return; // the CLI owns exactly one invocation record
      const saved = appendLogical(store, record.kind, record, redact);
      if (record.kind === 'quote') { counts.quoteCount++; if (record.qualifies) counts.qualifiedCount++; }
      if (record.kind === 'delayed_recheck') counts.recheckCount++;
      if (record.kind === 'fork_simulated') counts.forkSimulationCount++;
      return saved;
    };
    if (args.command !== 'report') client = paceBatchItems((io.modules?.createClient ?? createClient)(clientOptions(settings)));
    if (args.command === 'preflight' || args.command === 'scan' || args.command === 'fork-test') {
      const loader = io.modules?.loadRegistry ?? (await import('./registry/index.mjs')).loadRegistry;
      registry = await loader(settings.registryPath);
      if (registry?.chainId !== 8453) throw new Error('Registry must be for Base mainnet (8453).');
    }
    if (args.command === 'preflight') {
      const result = await (io.modules?.runPreflight ?? runPreflight)({ client, settings, registry });
      snapshot = result.snapshot;
      appendLogical(store, 'preflight', { id: randomUUID(), chainId: 8453, recordedAt: new Date().toISOString(), ...result }, redact);
      json(result);
      if (!result.ready) { status = 'failed'; exitCode = 1; errors = result.checks.filter(c => c.status !== 'ok' && c.name !== 'executionCost').map(c => `${c.name}: ${c.detail}`); }
      else if (result.checks.some(c => c.status !== 'ok')) status = 'partial';
    } else if (args.command === 'scan') {
      const chain = await client.request('eth_chainId', []);
      if (!isBaseChain(chain)) throw new Error('RPC chain ID is not Base mainnet (8453).');
      const scan = io.modules?.runScan ?? (await import('./scan.mjs')).runScan;
      const provider = io.modules?.makeExecutionInputsProvider ?? (await import('./execution.mjs')).makeExecutionInputsProvider;
      const result = await scan({ settings, registry, request: client.request,
        getAttemptCount: () => client.stats().requests, readRecords: () => readRecords(store),
        append, now: () => new Date(), getExecutionInputs: provider({ client, settings, registry }) });
      snapshot = result?.snapshot ?? null;
      counts = Object.fromEntries(Object.keys(counts).map(key => [key, result?.[key] ?? 0]));
      if (result?.status === 'failed') { status = 'failed'; exitCode = 1; }
      else if (result?.status === 'partial') status = 'partial';
      errors = result?.errors ?? [];
      json({ command: 'scan', status, ...counts, snapshot, rpcAttempts: client.stats().requests });
    } else if (args.command === 'report') {
      const reportModule = io.modules?.report ?? await import('./report.mjs');
      const report = await reportModule.buildReport(readRecords(store));
      if (args.csvPath) await writeFile(resolve(io.cwd ?? process.cwd(), args.csvPath), redact.string(reportModule.renderCsv(report)), 'utf8');
      json(report);
    } else if (args.command === 'fork-test') {
      for await (const record of readRecords(store)) if (record.kind === 'quote' && record.id === args.quoteId) { quote = record; break; }
      if (!quote) throw new Error('Selected quote ID was not found in the journal.');
      const chain = await client.request('eth_chainId', []);
      if (!isBaseChain(chain)) throw new Error('RPC chain ID is not Base mainnet (8453).');
      const first = registry.pools.find(p => p.address.toLowerCase() === quote.firstPool?.toLowerCase());
      const second = registry.pools.find(p => p.address.toLowerCase() === quote.secondPool?.toLowerCase());
      const weth = registry.tokens.WETH.address.toLowerCase();
      const other = p => [p?.token0?.toLowerCase(), p?.token1?.toLowerCase()].find(x => x && x !== weth);
      if (quote.chainId !== 8453 || !quote.snapshot || !first || !second || first.address.toLowerCase() === second.address.toLowerCase() ||
          other(first) !== other(second) || other(first) !== quote.intermediateToken?.toLowerCase() ||
          ![first, second].every(p => [p.token0.toLowerCase(), p.token1.toLowerCase()].includes(weth)) ||
          typeof quote.amountInWei !== 'bigint' || quote.amountInWei <= 0n ||
          typeof quote.firstQuote?.amountOut !== 'bigint' || quote.firstQuote.amountOut <= 0n ||
          typeof quote.secondQuote?.amountOut !== 'bigint' || quote.secondQuote.amountOut <= 0n) {
        throw new Error('Selected quote has an invalid Base route or snapshot.');
      }
      const pinned = await client.request('eth_getBlockByNumber', [`0x${quote.snapshot.number.toString(16)}`, false]);
      if (pinned?.hash?.toLowerCase() !== quote.snapshot.hash.toLowerCase()) throw new Error('Selected quote block is no longer canonical.');
      const runner = io.modules?.runForkTest ?? (await import('./fork/index.mjs')).runForkTest;
      const result = await runner({ client, settings, registry, quote });
      validateForkResult(result, quote);
      const after = await client.request('eth_getBlockByNumber', [`0x${quote.snapshot.number.toString(16)}`, false]);
      if (after?.hash?.toLowerCase() !== quote.snapshot.hash.toLowerCase()) throw new Error('Selected quote block changed during fork simulation.');
      forkOutput = result;
      snapshot = quote.snapshot;
      appendLogical(store, 'fork_simulated', forkRecord(result, quote), redact);
      counts.forkSimulationCount = 1;
      if (result.status === 'unavailable') { status = 'failed'; exitCode = 1; errors = [result.error ?? 'Fork simulation unavailable.', `Reproduce: ${forkReproduction(args)}`]; }
      else if (result.status === 'reverted') status = 'partial';
      json(result);
    }
  } catch (error) {
    status = 'failed'; exitCode = 1;
    const message = redact.string(error?.message ?? error);
    errors.push(message); log(message);
    if (args.command === 'fork-test' && !forkOutput) {
      const withReproduction = `${message} Reproduce: ${forkReproduction(args)}`;
      errors.push(withReproduction);
      forkOutput = forkFailure(quote, withReproduction);
      if (quote && store) {
        try { appendLogical(store, 'fork_simulated', forkRecord(forkOutput, quote), redact); counts.forkSimulationCount = 1; }
        catch (appendError) { log(appendError.message); }
      }
      json(forkOutput);
    }
  } finally {
    if (store && !runAppended) {
      try {
        const rpcAttempts = client?.stats?.().requests ?? 0;
        appendLogical(store, 'run', {
          id: runId, chainId: 8453, recordedAt: new Date().toISOString(), command: args.command,
          startedAt, finishedAt: new Date().toISOString(), status, snapshot,
          rpcAttempts, rpcSpendNanoUsd: settings.rpcNanoUsdPerRequest === null ? null : BigInt(rpcAttempts) * settings.rpcNanoUsdPerRequest,
          ...counts, errors: redact.value(errors),
        }, redact);
        runAppended = true;
      } catch (error) { exitCode = 1; log(`Could not record invocation: ${error.message}`); }
    }
    try { unlock(); } catch (error) { exitCode = 1; log(`Could not release data directory lock: ${error.message}`); }
  }
  return exitCode;
}
