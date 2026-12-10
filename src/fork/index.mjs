import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { measureHistoricalExecution } from '../execution.mjs';
import { localRequester } from './local.mjs';
import { checkOrigin, ForkError, HOST, startBridge, validateSnapshot } from './bridge.mjs';
import { childProcess, deadline, scope } from './process.mjs';
import { forkInputs, parseForkResult, unavailable } from './result.mjs';

const TOTAL_MS = 180_000;
const START_MS = 45_000;
const FORGE_MS = 120_000;
const HARNESS = 'contracts/test/BaseFork.t.sol';

async function pinnedAnvil({ client, settings, snapshot, signal: parent }, fn) {
  snapshot = validateSnapshot(snapshot);
  if (typeof client?.request !== 'function' ||
      !Number.isSafeInteger(settings?.requestTimeoutMs) || settings.requestTimeoutMs <= 0) {
    throw new ForkError('Fork needs the invocation RPC client and a valid request timeout');
  }
  const timeoutMs = Math.min(settings.requestTimeoutMs, TOTAL_MS);
  const total = scope(TOTAL_MS, 'Local fork deadline exceeded', parent);
  const interrupted = new AbortController();
  const signal = AbortSignal.any([total.signal, interrupted.signal]);
  const onInterrupt = () => interrupted.abort(new ForkError('Local fork interrupted'));
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onInterrupt);

  const children = [];
  const startChild = (...args) => {
    signal.throwIfAborted();
    const child = childProcess(...args);
    children.push(child);
    return child;
  };
  const upstream = currentSignal => (method, params) => {
    currentSignal.throwIfAborted();
    return client.request(method, params);
  };
  let bridge;
  try {
    const startup = scope(START_MS, 'Anvil startup deadline exceeded', signal);
    let url, request, anvilExited;
    try {
      const origin = await deadline(checkOrigin(upstream(startup.signal), snapshot, 'Upstream'), startup.signal);
      bridge = await startBridge({ client, snapshot, requestTimeoutMs: Math.max(timeoutMs, START_MS) });
      let listening;
      const ready = new Promise(resolve => { listening = resolve; });
      const anvil = startChild('anvil', [
        '--host', HOST, '--port', '0', '--accounts', '0', '--network', 'base',
        '--disable-default-create2-deployer', '--no-storage-caching',
        '--no-fork-node-info', '--no-bal', '--no-rate-limit', '--retries', '0',
        '--timeout', String(START_MS), '--fork-url', bridge.url,
        '--fork-block-number', snapshot.number.toString(),
      ], {
        onOutput(output) {
          const match = output.match(/(?:^|\n)Listening on 127\.0\.0\.1:([1-9][0-9]{0,4})\r?\n/);
          if (match && Number(match[1]) <= 65535) listening('http://' + HOST + ':' + match[1]);
        },
      });
      anvilExited = anvil.done.then(({ failure }) => {
        throw failure ?? new ForkError(bridge.failure() ?? 'Anvil exited before the fork completed');
      });
      url = await deadline(Promise.race([ready, anvilExited]), startup.signal);
      // A single local EVM call may fan out into many bounded archive reads.
      request = localRequester(url, signal, Math.max(timeoutMs, 60_000));
      const localOrigin = await deadline(checkOrigin(request, snapshot, 'Anvil origin', true), startup.signal);
      if (localOrigin.timestamp !== origin.timestamp || localOrigin.stateRoot !== origin.stateRoot ||
          localOrigin.baseFeePerGas !== origin.baseFeePerGas) {
        throw new ForkError('Anvil origin context does not match upstream');
      }
    } finally {
      startup.dispose();
    }

    const reset = local => {
      const blockNumber = Number(snapshot.number);
      if (!Number.isSafeInteger(blockNumber)) throw new ForkError('Anvil reset block number is out of range');
      return local('anvil_reset', [{ forking: { jsonRpcUrl: bridge.url, blockNumber } }]);
    };
    let value, callbackFailure;
    try {
      const work = fn({ url, request, reset }, { signal, startChild });
      value = await deadline(Promise.race([work, anvilExited]), signal);
    } catch (error) {
      callbackFailure = { error };
    }
    signal.throwIfAborted();
    await deadline(checkOrigin(upstream(signal), snapshot, 'Upstream'), signal);
    await deadline(Promise.race([checkOrigin(request, snapshot, 'Anvil origin'), anvilExited]), signal);
    if (bridge.failure()) throw new ForkError(bridge.failure(), 'archive-read-unavailable');
    if (callbackFailure) throw callbackFailure.error;
    return value;
  } finally {
    interrupted.abort(new ForkError('Local fork has closed'));
    // Stop local execution before removing its only upstream transport.
    try {
      const stopped = await Promise.allSettled(children.reverse().map(child => child.stop()));
      const failed = stopped.find(result => result.status === 'rejected');
      if (failed) throw new ForkError('Local fork subprocess cleanup failed');
    } finally {
      try { await bridge?.close(); }
      finally {
        try { total.signal.throwIfAborted(); }
        finally {
          total.dispose();
          process.off('SIGINT', onInterrupt);
          process.off('SIGTERM', onInterrupt);
        }
      }
    }
  }
}

/** Run a trusted callback against an isolated, disposable local Base fork. */
export function withPinnedAnvil(options, fn) {
  return pinnedAnvil(options, local => fn(local));
}

async function harnessRegistry(settings) {
  try {
    await access(HARNESS);
    const registryRoot = await realpath('src/registry');
    const registry = await realpath(settings.registryPath);
    const relative = path.relative(registryRoot, registry);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error();
    }
    return path.join('src/registry', relative);
  } catch {
    throw new ForkError('BaseFork.t.sol or a registry below src/registry is unavailable');
  }
}

/** Simulate a journal quote using the offline Solidity harness. */
export async function runForkTest({ client, settings, registry, quote }) {
  let inputs;
  try {
    quote = structuredClone(quote);
    inputs = forkInputs(registry, quote, settings.minNetMarginWei);
    const registryPath = await harnessRegistry(settings);
    const result = await pinnedAnvil({ client, settings, snapshot: inputs.snapshot },
      async ({ url }, { signal, startChild }) => {
        const timeout = scope(FORGE_MS, 'Forge test deadline exceeded', signal);
        const forge = startChild('forge', [
          'test', '--offline', '--extra-output', 'storageLayout', '--color', 'never', '--no-storage-caching',
          '--match-path', HARNESS, '--match-test', '^testPinnedFlashLoanRoundTrip\\(\\)$', '-vv',
        ], {
          env: {
            FLASHSCAN_FORK: '1',
            BASE_RPC_URL: url,
            FLASHSCAN_FORK_BLOCK_NUMBER: inputs.identity.blockNumber,
            FLASHSCAN_FORK_BLOCK_HASH: inputs.identity.blockHash,
            FLASHSCAN_FORK_FIRST_POOL: inputs.identity.firstPool,
            FLASHSCAN_FORK_SECOND_POOL: inputs.identity.secondPool,
            FLASHSCAN_FORK_AMOUNT_WEI: inputs.identity.amountInWei,
            FLASHSCAN_FORK_MIN_FIRST_OUT: inputs.minFirstOut.toString(),
            FLASHSCAN_FORK_MIN_FINAL_OUT: inputs.minFinalOut.toString(),
            FLASHSCAN_FORK_REGISTRY_PATH: registryPath,
          },
        });
        try {
          const result = await deadline(forge.done, timeout.signal);
          if (result.failure) throw result.failure;
          if (result.code !== 0) {
            if (/solc[^\n]*(?:not installed|not found)|can't install[^\n]*offline/i.test(result.stderr + result.output)) {
              throw new ForkError('Pinned Solidity compiler is unavailable to offline Forge');
            }
            const output = result.output + '\n' + result.stderr;
            const known = ['wrong RPC block hash', 'fork header changed', 'insufficient lender WETH',
              'wrong local fork chain or height', 'pinned RPC block unavailable', 'canonical RPC block unavailable'];
            const reason = known.find(message => output.includes(message));
            throw new ForkError(reason ? 'Forge harness failed: ' + reason :
              'Forge failed to complete the offline pinned harness');
          }
          if (/no tests match|\[SKIP(?::|\])/i.test(result.output + result.stderr)) {
            throw new ForkError('Forge did not run the pinned flash-loan test');
          }
          return parseForkResult(result.output, inputs);
        } catch (error) {
          await forge.stop();
          throw error;
        } finally {
          timeout.dispose();
        }
      });
    if (result.status !== 'repaid') return result;
    const measured = await measureHistoricalExecution({ client, settings, registry, inputs, quote });
    if (!measured.gas) return { ...result, gasMissing: measured.missing };
    if (measured.provenance.afterRepayWethWei !== BigInt(result.afterRepayWethWei)) {
      throw new ForkError('Forge and Anvil post-repayment balances disagree');
    }
    return { ...result, gasUsed: measured.gas.gasUsed.toString(), gasSource: measured.gas.source,
      envelope: { type: 2, chainId: 8453, from: measured.provenance.from, to: measured.tx.to,
        nonce: measured.tx.nonce.toString(), gasLimit: measured.tx.gasLimit.toString(),
        maxFeePerGas: measured.tx.maxFeePerGas.toString(), maxPriorityFeePerGas: measured.tx.maxPriorityFeePerGas.toString(),
        data: measured.tx.data, value: '0', accessList: [],
        serializedBytesWithPlaceholderSignature: measured.provenance.serializedEnvelopeBytes } };
  } catch (error) {
    if (error?.kind === 'reorg' && !(error instanceof ForkError)) {
      error = new ForkError('Execution origin is no longer canonical');
    } else if (error?.kind === 'stale' && !(error instanceof ForkError)) {
      error = new ForkError('Execution origin context or fork state changed');
    }
    return unavailable(inputs?.identity, quote, error);
  }
}
