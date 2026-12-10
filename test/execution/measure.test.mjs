import test from 'node:test';
import assert from 'node:assert/strict';
import { executionArgs } from './measure.mjs';
import { input, registry } from './fixtures.mjs';

function record() {
  const i = input();
  const quote = q => ({ ...q, sqrtPriceX96After: 123n, initializedTicksCrossed: 1, quoterGasEstimate: 456n });
  return JSON.parse(JSON.stringify({ kind: 'quote', chainId: 8453, snapshot: i.snapshot, amountInWei: i.amountIn,
    firstPool: i.route.firstPool.address, secondPool: i.route.secondPool.address, intermediateToken: i.route.intermediateToken,
    firstQuote: quote(i.firstQuote), secondQuote: quote(i.secondQuote) }, (_, v) => typeof v === 'bigint' ? String(v) : v));
}
test('UNIT fixture: reproduction preserves exact journal route, snapshot and base units', () => {
  const args = executionArgs(record(), registry);
  assert.equal(args.amountIn, 1000n);
  assert.equal(args.firstQuote.amountOut, 2000n);
  assert.deepEqual(args.snapshot, input().snapshot);
  assert.deepEqual(args.route, input().route);
});
test('UNIT fixture: reproduction refuses missing quote data or unregistered pools', () => {
  for (const change of [r => { r.firstQuote = null; }, r => { r.firstPool = '0x1234'; },
    r => { r.amountInWei = '1e18'; }, r => { r.snapshot.baseFeePerGas = null; },
    r => { r.chainId = 1; }, r => { r.kind = 'fork_simulated'; }]) {
    const r = record(); change(r);
    assert.throws(() => executionArgs(r, registry));
  }
});
