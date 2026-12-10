import { createHash, randomUUID } from 'node:crypto';
import { getPinnedBlock, assertFresh, parseQuantity, RpcError, ReorgError, StaleError, FutureBlockError } from './rpc/index.mjs';
import tokens from '../evidence/tokens.json' with { type: 'json' };
import morpho from '../evidence/morpho.json' with { type: 'json' };

const CHAIN_ID = 8453;
const WETH = tokens.entries.find(entry => entry.name === 'WETH').address.toLowerCase();
const zeroFeeLenders = new Set(morpho.entries.filter(entry => morpho.chainId === CHAIN_ID &&
  entry.flashFeeBps === 0 && entry.flashLoan?.signature === 'flashLoan(address,uint256,bytes)' &&
  entry.callback?.signature === 'onMorphoFlashLoan(uint256,bytes)').map(entry => entry.address.toLowerCase()));
const hashPattern = /^0x[0-9a-f]{64}$/i;
const adapterLoaders = {
  uniswapV3: () => import('./adapters/uniswapV3.mjs'),
  slipstream: () => import('./adapters/slipstream.mjs'),
};

class ScanError extends Error {}
class ScanStop extends ScanError {}
class SnapshotNotFound extends ScanError {}

function uint(value) {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)) return BigInt(value);
  throw new ScanError('Invalid unsigned quantity');
}

function snapshotOf(block) {
  if (typeof block?.hash !== 'string' || !hashPattern.test(block.hash)) {
    throw new ScanError('RPC returned an incomplete block header');
  }
  return {
    number: uint(block.number),
    hash: block.hash.toLowerCase(),
    timestamp: uint(block.timestamp),
    baseFeePerGas: block.baseFeePerGas == null ? null : uint(block.baseFeePerGas),
  };
}

function idFor(...parts) {
  return createHash('sha256').update(parts.join(':')).digest('hex');
}

function routeKey(route) {
  return `${CHAIN_ID}:${route.firstPool.address}:${route.secondPool.address}`;
}

/** Enumerate ordered exact-input round trips over the same token pair. */
export function enumerateRoutes(registry) {
  const weth = registry.tokens.WETH.address.toLowerCase();
  const intermediates = new Set([registry.tokens.USDC.address, registry.tokens.cbBTC.address]
    .map(address => address.toLowerCase()));
  const pairs = new Map();
  for (const pool of registry.pools) {
    const token0 = pool.token0.toLowerCase();
    const token1 = pool.token1.toLowerCase();
    const intermediate = token0 === weth ? token1 : token1 === weth ? token0 : null;
    if (!intermediates.has(intermediate) || pairs.has(pool.address.toLowerCase())) continue;
    pairs.set(pool.address.toLowerCase(), { pool, intermediate });
  }

  const routes = [];
  for (const first of pairs.values()) {
    for (const second of pairs.values()) {
      if (first === second || first.intermediate !== second.intermediate) continue;
      routes.push({
        tokenIn: weth,
        intermediateToken: first.intermediate,
        firstPool: first.pool,
        secondPool: second.pool,
      });
    }
  }
  return routes;
}

function exclusiveGroups(routes, hash) {
  const components = new Map();
  for (const { firstPool, secondPool } of routes) {
    const first = components.get(firstPool.address) ?? new Set([firstPool.address]);
    const second = components.get(secondPool.address) ?? new Set([secondPool.address]);
    if (first === second) continue;
    for (const address of second) first.add(address);
    for (const address of first) components.set(address, first);
  }
  const ids = new Map();
  for (const component of new Set(components.values())) {
    const id = idFor('group', hash, ...[...component].sort());
    for (const address of component) ids.set(address, id);
  }
  return ids;
}

function checkFresh(snapshot, settings, now, reserveMs = 0) {
  try {
    // Two seconds permits wall-clock skew. It does not set the L2 block interval.
    assertFresh(snapshot, settings.maxSnapshotAgeSeconds, now);
  } catch (error) {
    if (error instanceof FutureBlockError) throw new ScanStop('Snapshot timestamp is in the future');
    if (error instanceof StaleError) throw new ScanStop('Snapshot is stale');
    throw error;
  }
  const age = BigInt(now().getTime()) - snapshot.timestamp * 1000n;
  if (age + BigInt(reserveMs) > BigInt(settings.maxSnapshotAgeSeconds) * 1000n) {
    throw new ScanStop('Snapshot work stopped to reserve time for canonicality verification');
  }
}

function evaluation(route, amountInWei, lenderLiquidityWei, settings) {
  return {
    routeKey: routeKey(route),
    intermediateToken: route.intermediateToken,
    firstPool: route.firstPool.address,
    secondPool: route.secondPool.address,
    amountInWei, lenderLiquidityWei,
    firstQuote: null, secondQuote: null, grossDeltaWei: null, cost: null, netWei: null,
    minNetMarginWei: settings.minNetMarginWei,
    qualifies: false, error: null,
  };
}

function failure(row, error) {
  row.error = error;
  return row;
}

function venueKey(pool) {
  return pool.venue === 'uniswapV3' ? { fee: pool.fee } : { tickSpacing: pool.tickSpacing };
}

function snapshotEvaluator(ctx, snapshot, ethCall, partial) {
  const { registry, settings } = ctx;
  const identities = new Map();
  const quotes = new Map();

  async function verifyPool(pool) {
    if (!identities.has(pool.address)) {
      identities.set(pool.address, (async () => {
        const adapter = await adapterLoaders[pool.venue]();
        const { factory } = registry.venues[pool.venue];
        const call = adapter.buildGetPoolCall({
          factory: factory.address, tokenA: pool.token0, tokenB: pool.token1, ...venueKey(pool),
        });
        return adapter.decodeGetPool(await ethCall(call))?.toLowerCase() === pool.address;
      })());
    }
    return identities.get(pool.address);
  }

  async function quote(pool, tokenIn, tokenOut, amountIn) {
    const key = `${pool.address}:${tokenIn}:${amountIn}`;
    if (!quotes.has(key)) {
      quotes.set(key, (async () => {
        const adapter = await adapterLoaders[pool.venue]();
        const { quoter } = registry.venues[pool.venue];
        const call = adapter.buildQuoteCall({
          quoter: quoter.address, tokenIn, tokenOut, amountIn, ...venueKey(pool),
        });
        return adapter.decodeQuote(await ethCall(call));
      })());
    }
    return quotes.get(key);
  }

  return async (route, amountIn, liquidity) => {
    const row = evaluation(route, amountIn, liquidity, settings);
    const { firstPool, secondPool, tokenIn, intermediateToken } = route;
    if (amountIn > liquidity) return failure(row, 'Principal exceeds live Morpho WETH liquidity');

    let stage = 'Factory resolution unavailable';
    try {
      if (!(await verifyPool(firstPool)) || !(await verifyPool(secondPool))) {
        partial('Pool failed pinned factory resolution');
        return failure(row, 'Pool failed pinned factory resolution');
      }
      stage = 'First-leg quote unavailable';
      row.firstQuote = await quote(firstPool, tokenIn, intermediateToken, amountIn);
      if (row.firstQuote.amountOut <= 0n) return failure(row, 'First leg returned no intermediate tokens');
      stage = 'Second-leg quote unavailable';
      row.secondQuote = await quote(secondPool, intermediateToken, tokenIn, row.firstQuote.amountOut);
    } catch (error) {
      if (error instanceof ScanStop) throw error;
      partial(stage);
      return failure(row, stage);
    }

    row.grossDeltaWei = row.secondQuote.amountOut - amountIn;
    if (row.grossDeltaWei <= 0n) return failure(row, 'Gross WETH delta is nonpositive');

    let inputs;
    try {
      inputs = await ctx.getExecutionInputs?.({
        route, snapshot, amountIn, firstQuote: row.firstQuote, secondQuote: row.secondQuote,
      });
    } catch (error) {
      if (error instanceof ReorgError || error instanceof StaleError) {
        throw new ScanError('Execution provider rejected the pinned snapshot');
      }
      partial('Execution inputs unavailable');
    }
    const missing = Array.isArray(inputs?.missing)
      ? [...new Set(inputs.missing.slice(0, 16).map(reason =>
        typeof reason === 'string' && /^execution:[a-z0-9-]{1,80}$/.test(reason)
          ? reason : 'execution:unavailable'))] : [];
    if (inputs?.incomplete === true && missing.length === 0) missing.push('execution:unavailable');
    let provenance = inputs?.provenance ?? null;
    if (provenance?.simulationBlock) {
      // Keep the context used by the provider without persisting a whole RPC
      // header, including its unbounded list of block transactions.
      const header = provenance.simulationBlock;
      const fields = ['number', 'hash', 'parentHash', 'timestamp', 'baseFeePerGas',
        'gasLimit', 'stateRoot', 'mixHash', 'miner'];
      provenance = { ...provenance, simulationBlock: Object.fromEntries(fields
        .filter(field => typeof header[field] === 'string' && /^0x[\da-f]{1,64}$/i.test(header[field]))
        .map(field => [field, header[field]])) };
    }
    row.execution = { gas: inputs?.gas ?? null, tx: inputs?.tx ?? null, provenance,
      incomplete: inputs?.gas == null || inputs?.tx == null || missing.length > 0, missing };

    let stopped;
    const costCall = async call => {
      try {
        return await ethCall(call);
      } catch (error) {
        if (error instanceof ScanStop) stopped = error;
        else partial('Pinned fee read unavailable');
        throw error;
      }
    };
    try {
      const { estimateCost } = await import('./cost.mjs');
      row.cost = await estimateCost({
        settings, registry, snapshot, ethCall: costCall,
        loanFeeWei: 0n, gas: inputs?.gas ?? null, tx: inputs?.tx ?? null,
      });
    } catch (error) {
      if (error instanceof ReorgError || error instanceof StaleError) {
        throw new ScanError('Fee oracle rejected the pinned snapshot');
      }
      partial('Cost estimation unavailable');
    }
    if (stopped) throw stopped;
    if (row.execution.incomplete && row.cost) {
      row.cost.incomplete = true;
      row.cost.totalCostWei = null;
      row.cost.missing = [...new Set([...row.cost.missing, ...missing])];
    }
    if (row.cost?.incomplete !== false || typeof row.cost.totalCostWei !== 'bigint' ||
        row.cost.totalCostWei < 0n) {
      partial('Execution cost is incomplete');
      return failure(row, 'Execution cost is incomplete');
    }

    row.netWei = row.grossDeltaWei - row.cost.totalCostWei;
    if (row.netWei <= 0n) return failure(row, 'Net WETH delta is nonpositive');
    if (row.netWei < settings.minNetMarginWei) return failure(row, 'Net WETH delta is below minimum margin');
    row.qualifies = true;
    return row;
  };
}

function quoteIdentity(row, snapshot) {
  return idFor('quote', snapshot.hash.toLowerCase(),
    `${CHAIN_ID}:${row.firstPool.toLowerCase()}:${row.secondPool.toLowerCase()}`, uint(row.amountInWei));
}

async function resumeState(ctx, snapshot, routes, partial) {
  const completed = new Map();
  const orphaned = new Set();
  // Read outcomes before selecting originals; the store groups iteration by kind.
  for await (const row of ctx.readRecords({ kind: 'delayed_recheck' })) {
    if (row.chainId !== CHAIN_ID || row.kind !== 'delayed_recheck') continue;
    const key = quoteIdentity(row, row.originalSnapshot);
    let state = completed.get(key);
    if (!state) {
      state = { offsets: new Set(), lastHeight: -1n };
      completed.set(key, state);
    }
    state.offsets.add(row.offsetBlocks);
    const height = uint(row.snapshot.number);
    if (height > state.lastHeight) state.lastHeight = height;
    if (row.originalCanonical === false) orphaned.add(row.originalSnapshot.hash.toLowerCase());
  }

  const seen = new Set();
  const pending = new Map();
  for await (const row of ctx.readRecords({ kind: 'quote' })) {
    if (row.chainId !== CHAIN_ID || row.kind !== 'quote') continue;
    const key = quoteIdentity(row, row.snapshot);
    if (row.snapshot.hash.toLowerCase() === snapshot.hash) {
      seen.add(key);
      continue;
    }
    if (!row.qualifies || pending.has(key) || !Array.isArray(row.recheckBlockOffsets)) continue;
    const state = completed.get(key);
    if (orphaned.has(row.snapshot.hash.toLowerCase()) || state?.lastHeight >= snapshot.number) continue;
    const originalSnapshot = snapshotOf(row.snapshot);
    const offsetBlocks = row.recheckBlockOffsets.find(offset => !state?.offsets.has(offset));
    if (offsetBlocks === undefined) continue;
    const targetBlock = originalSnapshot.number + BigInt(offsetBlocks);
    if (targetBlock > snapshot.number) continue;
    if (pending.size >= ctx.settings.maxRequestsPerRun) {
      partial('Due rechecks exceed the per-run work limit');
      continue;
    }
    pending.set(key, {
      original: row, route: routes.get(row.routeKey), originalSnapshot, offsetBlocks, targetBlock,
    });
  }
  return { seen, pending };
}

function recheckOutcome(row, originalCanonical) {
  if (originalCanonical === false) return 'orphaned';
  if (originalCanonical === null || row.grossDeltaWei === null) return 'unavailable';
  if (row.qualifies) return 'qualified';
  if (row.grossDeltaWei > 0n && row.netWei === null) return 'incomplete';
  return 'below_margin';
}

/** Observe one complete Base head and append validated quotes and due rechecks. */
export async function runScan(ctx) {
  const { registry, settings, now } = ctx;
  // A store-backed caller may pass store.runId alongside its bound append callback.
  const runId = ctx.runId ?? randomUUID();
  const startedAt = now().toISOString();
  const errors = new Set();
  const partial = reason => errors.add(reason);
  const base = (kind, id) => ({
    kind, id, schemaVersion: 1, chainId: CHAIN_ID, runId, recordedAt: now().toISOString(),
  });
  let snapshot = null;
  let quoteCount = 0;
  let qualifiedCount = 0;
  let recheckCount = 0;
  let failed = false;
  const records = [];

  const attempts = settings.maxAttempts;
  const request = async (method, params, reserve = attempts) => {
    if (ctx.getAttemptCount() + attempts + reserve > settings.maxRequestsPerRun) {
      throw new ScanStop('RPC budget reserved for snapshot verification or exhausted');
    }
    try {
      return await (reserve === 0 ? ctx.verifySnapshotRequest ?? ctx.request : ctx.request)(method, params);
    } catch (error) {
      if (error?.kind === 'cap') throw new ScanStop('RPC budget exhausted');
      if (error instanceof ReorgError || error instanceof StaleError) throw error;
      // Only include diagnostics sanitized by the shared transport.
      if (!(error instanceof RpcError)) throw new ScanError(`${method} failed`);
      if (error.unsupportedBlockHash) throw new ScanError(`${method} failed: canonical block-hash reads unsupported`);
      const diagnostic = [error.message, error.code].filter(value => value != null).join(', ');
      if (error.code === -32001) throw new SnapshotNotFound(`${method} failed: ${diagnostic}`);
      throw new ScanError(`${method} failed: ${diagnostic}`);
    }
  };
  const blockAt = height => `0x${height.toString(16)}`;
  const timeReserve = Math.min(settings.requestTimeoutMs, settings.maxSnapshotAgeSeconds * 250);
  const checkWorkTime = () => checkFresh(snapshot, settings, now, timeReserve);

  try {
    if (registry.chainId !== CHAIN_ID || registry.tokens.WETH.address.toLowerCase() !== WETH ||
        registry.morpho.wethFlashLoanFeeBps !== 0 || !zeroFeeLenders.has(registry.morpho.address.toLowerCase()) ||
        registry.pools.length > 20) {
      throw new ScanError('Registry is outside the verified Base WETH zero-fee scan scope');
    }
    if (parseQuantity(await request('eth_chainId', [])) !== BigInt(CHAIN_ID)) {
      throw new ScanError('RPC chain ID is not Base 8453');
    }
    const { buildLiquidityCall, decodeLiquidity } = await import('./adapters/morpho.mjs');
    const liquidityCall = buildLiquidityCall({ morpho: registry.morpho.address, weth: WETH });
    const ethCall = call => {
      checkWorkTime();
      return request('eth_call', [call, { blockHash: snapshot.hash, requireCanonical: true }]);
    };
    const capture = async () => {
      snapshot = await getPinnedBlock({ request }, 'latest', {
        maxAgeSeconds: settings.maxSnapshotAgeSeconds, now,
      });
      return decodeLiquidity(await ethCall(liquidityCall));
    };
    let liquidity;
    try { liquidity = await capture(); }
    catch (error) {
      // A provider can announce a head before its state is available on every
      // backend. Reacquire once before any candidate work, with the same budget.
      if (!(error instanceof SnapshotNotFound)) throw error;
      liquidity = await capture();
    }
    const routes = enumerateRoutes(registry);
    if (routes.length === 0) partial('Registry has no eligible two-pool WETH round trips');
    const routeIndex = new Map(routes.map(route => [routeKey(route), route]));
    const groupIds = exclusiveGroups(routes, snapshot.hash);
    const { seen, pending } = await resumeState(ctx, snapshot, routeIndex, partial);
    const evaluate = snapshotEvaluator(ctx, snapshot, ethCall, partial);

    try {
      const originals = new Map();
      for (const item of pending.values()) {
        checkWorkTime();
        const { original, route, originalSnapshot, offsetBlocks, targetBlock } = item;
        if (!originals.has(originalSnapshot.hash)) {
          let canonical = null;
          try {
            const header = await request('eth_getBlockByNumber', [blockAt(originalSnapshot.number), false], attempts);
            if (header && uint(header.number) === originalSnapshot.number &&
                typeof header.hash === 'string' && hashPattern.test(header.hash)) {
              canonical = header.hash.toLowerCase() === originalSnapshot.hash;
            }
          } catch (error) {
            if (error instanceof ScanStop) throw error;
          }
          originals.set(originalSnapshot.hash, canonical);
        }
        const originalCanonical = originals.get(originalSnapshot.hash);
        const amountIn = uint(original.amountInWei);
        let row;
        if (originalCanonical === true && route) {
          row = await evaluate(route, amountIn, liquidity);
        } else {
          const error = originalCanonical === false ? 'Original block was orphaned'
            : originalCanonical === null ? 'Original canonicality unavailable' : 'Original route absent from registry';
          if (originalCanonical !== false) partial(error);
          row = failure(evaluation({
            intermediateToken: original.intermediateToken,
            firstPool: { address: original.firstPool },
            secondPool: { address: original.secondPool },
          }, amountIn, liquidity, settings), error);
        }
        records.push({
          ...base('delayed_recheck', idFor('recheck', original.id, offsetBlocks)), ...row,
          originalQuoteId: original.id, originalSnapshot, offsetBlocks, targetBlock,
          snapshot, originalCanonical, outcome: recheckOutcome(row, originalCanonical),
        });
      }

      let evaluations = 0;
      for (const amountIn of settings.loanSizesWei) {
        for (const route of routes) {
          const id = idFor('quote', snapshot.hash, routeKey(route), amountIn);
          if (seen.has(id)) continue;
          if (evaluations++ >= settings.maxRequestsPerRun) {
            throw new ScanStop('Quote evaluations exceed the per-run work limit');
          }
          checkWorkTime();
          records.push({
            ...base('quote', id), ...await evaluate(route, amountIn, liquidity), snapshot,
            exclusiveGroupId: groupIds.get(route.firstPool.address),
            recheckBlockOffsets: settings.recheckBlockOffsets.slice(),
          });
        }
      }
    } catch (error) {
      if (!(error instanceof ScanStop)) throw error;
      partial(error.message);
    }

    const canonical = await getPinnedBlock({
      request: (method, params) => request(method, params, 0),
    }, blockAt(snapshot.number));
    if (canonical.hash !== snapshot.hash || canonical.number !== snapshot.number) {
      throw new ScanError('Snapshot block is no longer canonical');
    }
    checkFresh(canonical, settings, now);
    if (canonical.timestamp !== snapshot.timestamp || canonical.baseFeePerGas !== snapshot.baseFeePerGas ||
        canonical.parentHash !== snapshot.parentHash) {
      throw new ScanError('Snapshot header changed during canonicality verification');
    }
  } catch (error) {
    if (error instanceof FutureBlockError) partial('Snapshot timestamp is in the future');
    else if (error instanceof StaleError) partial('Snapshot is stale');
    else partial(error instanceof ScanError ? error.message : 'Snapshot setup, liquidity, or journal read unavailable');
    snapshot = null;
    failed = true;
  }

  if (!failed) {
    // An append error interrupts the invocation. IDs and persisted rows remain the resume checkpoints.
    for (const row of records) {
      try { checkFresh(snapshot, settings, now); }
      catch (error) {
        if (!(error instanceof ScanStop)) throw error;
        partial(error.message);
        if (quoteCount + recheckCount === 0) { failed = true; snapshot = null; }
        break;
      }
      await ctx.append(row);
      if (row.kind === 'quote') {
        quoteCount++;
        if (row.qualifies) qualifiedCount++;
      } else {
        recheckCount++;
      }
    }
  }
  const rpcAttempts = ctx.getAttemptCount();
  const run = {
    ...base('run', runId), command: 'scan', startedAt, finishedAt: now().toISOString(),
    status: failed ? 'failed' : errors.size ? 'partial' : 'ok',
    snapshot, rpcAttempts,
    rpcSpendNanoUsd: settings.rpcNanoUsdPerRequest == null ? null
      : BigInt(rpcAttempts) * settings.rpcNanoUsdPerRequest,
    quoteCount, qualifiedCount, recheckCount, forkSimulationCount: 0, errors: [...errors],
  };
  await ctx.append(run);
  return run;
}
