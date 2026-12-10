// LOCAL EVM UNIT FIXTURE ONLY. Synthetic bytecode, no profitability evidence.
// Run explicitly: node test/execution/anvil-local.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { makeExecutionInputsProvider } from '../../src/execution.mjs';
import { input, settings, registry, artifact } from './fixtures.mjs';

const children = [];
async function start(extra = []) {
  const reservation = createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const child = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '8453', '--accounts', '0', '--silent', ...extra], { stdio: 'ignore' });
  children.push(child);
  let failed = false;
  child.on('error', () => { failed = true; });
  const url = `http://127.0.0.1:${port}`;
  let id = 0;
  const request = async (method, params = []) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(2000) });
    const body = await response.json();
    if (body.error) throw new Error(`local fixture RPC ${method} failed: ${body.error.code}`);
    return body.result;
  };
  for (let i = 0; i < 40; i++) {
    if (failed || child.exitCode !== null) throw new Error('local EVM fixture could not start');
    try { await request('eth_chainId'); return { url, request }; } catch { await pause(50); }
  }
  throw new Error('local EVM fixture startup timeout');
}
try {
  const upstream = await start();
  // balanceOf(address(4)) -> 10000, all other balances -> 0 (synthetic).
  await upstream.request('anvil_setCode', [registry.tokens.WETH.address, '0x600435600414601357600060005260206000f35b61271060005260206000f3']);
  await upstream.request('anvil_setCode', [registry.tokens.USDC.address, '0x600060005260206000f3']);
  await upstream.request('evm_mine');
  const b = await upstream.request('eth_getBlockByNumber', ['latest', false]);
  const args = input();
  args.snapshot = { number: BigInt(b.number), hash: b.hash, timestamp: BigInt(b.timestamp), baseFeePerGas: BigInt(b.baseFeePerGas) };
  const mockArtifact = structuredClone(artifact);
  // Constructor returns code that returns 100; trailing constructor args ignored.
  mockArtifact.bytecode.object = '0x600a600c600039600a6000f3606460005260206000f3';
  mockArtifact.deployedBytecode.object = '0x606460005260206000f3';
  mockArtifact.storageLayout = { storage: [], types: {} };
  const get = makeExecutionInputsProvider({ client: upstream, settings: { ...settings, requestTimeoutMs: 5000 }, registry }, {
    loadArtifact: async () => mockArtifact,
    withPinnedAnvil: async ({ snapshot }, fn) => {
      const local = await start(['--fork-url', upstream.url, '--fork-block-number', String(snapshot.number), '--no-storage-caching']);
      return fn(local);
    },
  });
  const result = await get(args);
  assert.ok(result.gas, `expected measurement: ${result.missing?.join(',')}`);
  assert.ok(result.gas.gasUsed >= 21000n);
  assert.equal(result.gas.sourceBlockHash, args.snapshot.hash);
  assert.equal(result.provenance.simulationBlock.timestamp, b.timestamp);
  console.log('PASS: local synthetic EVM fixture; pinned full estimate and constructor setup/revert. NOT economic evidence.');
} finally {
  for (const child of children) child.kill('SIGTERM');
  await Promise.all(children.map(child => child.exitCode !== null || child.pid === undefined ? undefined : new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  })));
}
