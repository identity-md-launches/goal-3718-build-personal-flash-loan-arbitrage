// OFFLINE transport fixtures. No Base observations, EVM executions or profit evidence.
import assert from 'node:assert/strict';
import { decodeCall, encodeParameters, selector } from '../../src/codec/index.mjs';
import { address as fixtureAddress, artifact, caller, executor } from '../execution/fixtures.mjs';

const qty = value => `0x${BigInt(value).toString(16)}`;
export const hash = n => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const word = n => encodeParameters(['uint256'], [n]);
const address = value => encodeParameters(['address'], [value]);
const selectorIs = (call, signature) => call.data.startsWith(selector(signature));
const swapResult = amount => encodeParameters(['uint256', 'uint160', 'uint32', 'uint256'], [amount, 2n, 1, 999n]);

export function transport(registry) {
  let ms = Date.UTC(2026, 11, 10, 10);
  const blocks = new Map(), requests = [], swaps = [];
  const fixture = {
    blocks, requests, swaps, mode: 'loss', missingArtifact: false,
    now: () => ms,
    sleep: async delay => { ms += delay; },
    head(height, elapsed = 200) {
      ms += elapsed;
      const header = { number: qty(height), hash: hash(height), parentHash: hash(height - 1),
        timestamp: qty(Math.floor(ms / 1000)), stateRoot: hash(height + 1000), baseFeePerGas: '0x7',
        gasLimit: qty(30_000_000), miner: fixtureAddress(50), mixHash: hash(42), transactions: [hash(12)] };
      blocks.set(header.number, header);
      fixture.current = header;
    },
  };
  const weth = registry.tokens.WETH.address;
  const deployments = Object.entries(registry.venues);
  const contracts = new Map(Object.values(registry.tokens).map(token => [token.address, token]));
  const principals = new Map();

  function contract(call) {
    if (selectorIs(call, 'aggregate3((address,bool,bytes)[])')) {
      assert.equal(call.to, registry.multicall.address);
      const [reads] = decodeCall('aggregate3((address,bool,bytes)[])', call.data);
      return encodeParameters(['(bool,bytes)[]'], [reads.map(([to,, data]) => [true, contract({ to: to.toLowerCase(), data })])]);
    }
    if (selectorIs(call, 'decimals()')) return word(contracts.get(call.to).decimals);
    if (selectorIs(call, 'balanceOf(address)')) {
      assert.equal(call.to, weth);
      assert.equal(decodeCall('balanceOf(address)', call.data)[0].toLowerCase(), registry.morpho.address);
      return word(100n * 10n ** 18n);
    }
    if (call.to === registry.feeOracle.address) {
      // Preflight still exercises the legacy method separately.
      if (selectorIs(call, 'getL1Fee(bytes)')) return word(11n);
      if (selectorIs(call, 'getOperatorFee(uint256)')) return fixture.badOperator ? '0x' : word(8n);
      decodeCall('getL1FeeUpperBound(uint256)', call.data);
      return fixture.badUpperBound ? '0x' : word(40n);
    }
    const pool = registry.pools.find(item => item.address === call.to);
    if (pool) {
      if (selectorIs(call, 'factory()')) return address(registry.venues[pool.venue].factory.address);
      if (selectorIs(call, 'token0()')) return address(pool.token0);
      if (selectorIs(call, 'token1()')) return address(pool.token1);
      assert(selectorIs(call, pool.venue === 'uniswapV3' ? 'fee()' : 'tickSpacing()'));
      return word(pool.fee ?? pool.tickSpacing);
    }
    for (const [venue, deployment] of deployments) {
      const key = venue === 'uniswapV3' ? 'uint24' : 'int24';
      const lookup = `getPool(address,address,${key})`;
      if (call.to === deployment.factory.address) {
        const [a, b, id] = decodeCall(lookup, call.data);
        const found = registry.pools.find(item => item.venue === venue && item.token0 === a.toLowerCase() &&
          item.token1 === b.toLowerCase() && BigInt(item.fee ?? item.tickSpacing) === id);
        return address(found.address);
      }
      if (call.to !== deployment.quoter.address) continue;
      if (selectorIs(call, 'factory()')) return address(deployment.factory.address);
      const [[a, b, amount, id, limit]] = decodeCall(`quoteExactInputSingle((address,address,uint256,${key},uint160))`, call.data);
      const tokenIn = a.toLowerCase(), tokenOut = b.toLowerCase();
      assert.equal(limit, 0n);
      assert(registry.pools.some(pool => pool.venue === venue && BigInt(pool.fee ?? pool.tickSpacing) === id &&
        [pool.token0, pool.token1].includes(tokenIn) && [pool.token0, pool.token1].includes(tokenOut)));
      let amountOut;
      if (tokenIn === weth) {
        amountOut = amount / 10n ** 10n + id;
        principals.set(`${tokenOut}:${amountOut}`, { amount, id });
      } else {
        assert.equal(tokenOut, weth);
        const principal = principals.get(`${tokenIn}:${amount}`);
        assert(principal !== undefined, 'leg two consumes the exact output of leg one');
        const positive = fixture.mode === 'gain' && (fixture.positivePair?.(principal.id, id) ?? true);
        amountOut = principal.amount + (positive ? 10n ** 16n : -1n);
      }
      swaps.push({ venue, tokenIn, tokenOut, id, amount, amountOut });
      return swapResult(amountOut);
    }
    assert.fail('Unexpected contract read');
  }

  fixture.fetch = async (_url, { body }) => {
    const { id, method, params } = JSON.parse(body);
    requests.push({ method, params });
    const reply = result => Response.json({ jsonrpc: '2.0', id, result });
    try {
      if (method === 'eth_chainId') return reply('0x2105');
      if (method === 'eth_getBlockByNumber') {
        if (params[0] === 'latest') return reply(fixture.current);
        return reply(fixture.numericHeader?.(params[0]) ?? fixture.blocks.get(params[0]) ?? null);
      }
      assert(['eth_getCode', 'eth_call'].includes(method), 'public transport only accepts read methods');
      assert.deepEqual(params[1], { blockHash: fixture.current.hash, requireCanonical: true });
      if (fixture.missingStateOnce && method === 'eth_call') {
        fixture.missingStateOnce = false;
        fixture.head(Number(fixture.current.number) + 1);
        return Response.json({ jsonrpc: '2.0', id, error: { code: -32001, message: 'not found' } });
      }
      if (fixture.rejectHash) {
        return Response.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unsupported blockHash fixture-secret' } });
      }
      return reply(method === 'eth_getCode' ? '0x60' : contract(params[0]));
    } catch (error) {
      fixture.error = error;
      throw error;
    }
  };

  // Keep the production execution provider. Emulate only the local node's RPC
  // and artifact bytes. Setup mutations never reach the public RPC transport.
  fixture.executionDependencies = {
    now: fixture.now, makeCaller: () => caller,
    loadArtifact: async () => {
      if (fixture.missingArtifact) throw new Error('fixture-secret');
      return structuredClone(artifact);
    },
    withPinnedAnvil: async ({ snapshot }, fn) => {
      const header = fixture.blocks.get(qty(snapshot.number));
      let accounts = {}, saved, localHeader = header;
      const setupHash = hash(42);
      const set = (who, field, value) => { (accounts[who] ??= {})[field] = value; };
      const get = (who, field, fallback) => accounts[who]?.[field] ?? fallback;
      const request = async (method, [a, b, c] = []) => {
        switch (method) {
          case 'eth_chainId': return '0x2105';
          case 'eth_getBlockByNumber': return a === 'latest' ? localHeader : header;
          case 'anvil_nodeInfo': return { forkConfig: { forkBlockNumber: header.number, forkBlockHash: header.hash } };
          case 'anvil_dumpState': return `0x${Buffer.from(JSON.stringify(accounts)).toString('hex')}`;
          case 'eth_getCode': return get(a, 'code', '0x');
          case 'eth_getBalance': return get(a, 'balance', '0x0');
          case 'eth_getTransactionCount': return get(a, 'nonce', '0x0');
          case 'eth_getStorageAt': return get(a, 'storage', word(0));
          case 'anvil_setCode': set(a, 'code', b); return null;
          case 'anvil_setBalance': set(a, 'balance', b); return null;
          case 'anvil_setNonce': set(a, 'nonce', b); return null;
          case 'anvil_setStorageAt': set(a, 'storage', c); return null;
          case 'anvil_setCoinbase': case 'anvil_impersonateAccount': case 'evm_setAutomine': return null;
          case 'evm_snapshot': saved = structuredClone(accounts); return '0x1';
          case 'evm_revert': accounts = saved; localHeader = header; return true;
          case 'eth_sendTransaction':
            set(executor, 'code', artifact.deployedBytecode.object);
            set(executor, 'storage', word(7));
            return setupHash;
          case 'evm_mine':
            localHeader = { ...header, number: qty(snapshot.number + 1n), hash: hash(9999), transactions: [setupHash] };
            return null;
          case 'eth_getTransactionReceipt':
            return { status: '0x1', contractAddress: executor, from: caller,
              transactionHash: setupHash, blockHash: localHeader.hash };
          case 'eth_estimateGas': return qty(200_001);
          case 'eth_call':
            if (!a.to) return encodeParameters(Array(7).fill('uint256'), [
              snapshot.number, snapshot.timestamp, snapshot.baseFeePerGas, 8453n,
              BigInt(header.gasLimit), BigInt(header.miner), BigInt(header.mixHash),
            ]);
            // The production provider measures the after-repayment balance;
            // the synthetic second leg for every measured route adds 0.01 WETH.
            if (a.to === executor) return word(10n ** 16n);
            return word(decodeCall('balanceOf(address)', a.data)[0].toLowerCase() === registry.morpho.address
              ? 100n * 10n ** 18n : 0n);
          default: assert.fail(`Unexpected local method ${method}`);
        }
      };
      return fn({ url: 'http://127.0.0.1:12345', request });
    },
  };
  return fixture;
}
