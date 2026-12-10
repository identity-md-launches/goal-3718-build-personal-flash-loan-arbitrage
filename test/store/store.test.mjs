// Every record here is a made-up fixture for the store. None of it is economic evidence.
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KINDS, SCHEMA_VERSION, openStore, restoreBigInts } from '../../src/store/index.mjs';

const T0 = '2026-03-01T12:00:00.000Z';
const FILE = 'quote-2026-03-01.jsonl';

function setup(t, start = T0) {
  const dir = mkdtempSync(join(tmpdir(), 'flashscan-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { time: start };
  const store = openStore(dir, { runId: 'run-1', now: () => new Date(clock.time) });
  return { dir, clock, store, path: join(dir, FILE) };
}
const all = (iterator) => Array.fromAsync(iterator);

test('KINDS is exactly the agreed list', () => {
  assert.deepEqual(KINDS, ['quote', 'delayed_recheck', 'fork_simulated', 'realized_live', 'run', 'preflight']);
  assert.ok(Object.isFrozen(KINDS));
});

const fixtures = {
  quote: { blockNumber: 100, amountInWei: 10n ** 18n, netWei: -123n, legs: [{ amountOut: 7n }, { amountOut: 8n }] },
  delayed_recheck: { candidateId: 'a', blockNumber: 105, netWei: -456n },
  fork_simulated: { blockNumber: 100, balanceBeforeWei: 0n, balanceAfterWei: 1n, reverted: false },
  run: { fromBlock: 100, toBlock: 105, requests: 42, spendUsd: 0.25, note: 'line\nbreak, "é" ' },
  preflight: { ok: false, missing: ['archive RPC'], detail: null },
};

for (const [kind, record] of Object.entries(fixtures)) {
  test(`round trip: ${kind}`, async (t) => {
    const { dir, store } = setup(t);
    const stored = store.append(kind, record);
    assert.deepEqual(readdirSync(dir), [`${kind}-2026-03-01.jsonl`]);
    const raw = readFileSync(join(dir, `${kind}-2026-03-01.jsonl`), 'utf8');
    assert.equal(raw.split('\n').length, 2, 'one line, ended by a newline');
    assert.deepEqual(JSON.parse(raw), stored);

    const bigints = ['amountInWei', 'netWei', 'legs.amountOut', 'balanceBeforeWei', 'balanceAfterWei'];
    const [read, ...rest] = await all(store.read({ kind, bigints }));
    assert.equal(rest.length, 0);
    assert.deepEqual(read, { schemaVersion: SCHEMA_VERSION, kind, runId: 'run-1', time: T0, ...record });
  });
}

test('realized_live is refused and reads as nothing', async (t) => {
  const { dir, store } = setup(t);
  assert.throws(() => store.append('realized_live', { profitWei: 0n }), /never recorded/);
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(join(dir, 'realized_live-2026-03-01.jsonl'),
    `${JSON.stringify({ schemaVersion: 1, kind: 'realized_live', runId: 'x', time: T0 })}\n`);
  assert.deepEqual(await all(store.read({ kind: 'realized_live' })), []);
  assert.deepEqual(await all(store.read()), []);
});

test('unknown kinds throw on append and at the read call', (t) => {
  const { dir, store } = setup(t);
  for (const kind of ['quotes', 'QUOTE', '', undefined, null, '../quote', 'toString']) {
    assert.throws(() => store.append(kind, {}), /unknown record kind/);
    if (kind !== undefined) assert.throws(() => store.read({ kind }), /unknown record kind/);
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('files rotate at UTC midnight and since/until select by time', async (t) => {
  const { dir, clock, store } = setup(t);
  const times = ['2026-02-28T23:59:59.999Z', '2026-03-01T00:00:00.000Z', '2026-03-01T18:00:00.000Z', '2026-03-02T00:00:00.000Z'];
  times.forEach((time, n) => {
    clock.time = time;
    store.append('quote', { n });
  });
  assert.deepEqual(readdirSync(dir).sort(), ['quote-2026-02-28.jsonl', FILE, 'quote-2026-03-02.jsonl']);

  const select = async (options) => (await all(store.read({ kind: 'quote', ...options }))).map(({ n }) => n);
  assert.deepEqual(await select({}), [0, 1, 2, 3]);
  assert.deepEqual(await select({ since: '2026-03-01' }), [1, 2, 3], 'since is inclusive');
  assert.deepEqual(await select({ until: '2026-03-01' }), [0], 'until is exclusive');
  assert.deepEqual(await select({ since: '2026-03-01T19:00:00+02:00', until: new Date(times[3]) }), [2]);
  assert.deepEqual(await select({ since: Date.parse(times[0]), until: Date.parse(times[0]) + 1 }), [0]);

  const oneDay = store.read({ kind: 'quote', since: '2026-03-01', until: '2026-03-02' });
  await all(oneDay);
  assert.equal(oneDay.stats.files, 1, 'other days are not opened');
  for (const since of ['2026-02-30', '2026-03-01T00:00:00', 'yesterday', NaN, null]) {
    assert.throws(() => store.read({ since }), /since must be/);
  }
});

test('reading without a kind covers every kind', async (t) => {
  const { store } = setup(t);
  for (const kind of Object.keys(fixtures).reverse()) store.append(kind, {});
  assert.deepEqual((await all(store.read())).map(({ kind }) => kind), Object.keys(fixtures));
});

test('a truncated last line is skipped and counted, at any cut', async (t) => {
  const { store, path } = setup(t);
  store.append('quote', { n: 1 });
  const keep = readFileSync(path).length;
  store.append('quote', { n: 2, text: 'é' });
  const full = readFileSync(path);
  for (let size = full.length - 2; size > keep; size -= 1) {
    writeFileSync(path, full.subarray(0, size));
    const records = store.read({ kind: 'quote' });
    assert.deepEqual((await all(records)).map(({ n }) => n), [1]);
    assert.equal(records.stats.truncated, 1);
    assert.equal(records.stats.malformed, 0);
    assert.deepEqual(records.stats.skipped, [{ file: FILE, line: 2, reason: 'truncated' }]);
  }
});

test('a last line that lost only its newline is whole and is read', async (t) => {
  const { store, path } = setup(t);
  store.append('quote', { n: 1 });
  truncateSync(path, readFileSync(path).length - 1);
  const records = store.read({ kind: 'quote' });
  assert.equal((await all(records)).length, 1);
  assert.equal(records.stats.truncated, 0);
  store.append('quote', { n: 2 });
  assert.deepEqual((await all(store.read({ kind: 'quote' }))).map(({ n }) => n), [1, 2]);
});

test('appending after a truncated line loses no new record and no old byte', async (t) => {
  const { store, path } = setup(t);
  store.append('quote', { n: 1 });
  appendFileSync(path, '{"schemaVersion":1,"ki');
  const before = readFileSync(path, 'utf8');
  store.append('quote', { n: 2 });
  assert.ok(readFileSync(path, 'utf8').startsWith(before));
  const records = store.read({ kind: 'quote' });
  assert.deepEqual((await all(records)).map(({ n }) => n), [1, 2]);
  assert.deepEqual(records.stats.skipped, [{ file: FILE, line: 2, reason: 'malformed' }]);
});

test('lines that are not records of the kind are counted, another schema version throws', async (t) => {
  const { store, path } = setup(t);
  const line = (fields) => `${JSON.stringify({ schemaVersion: 1, kind: 'quote', runId: 'r', time: T0, ...fields })}\n`;
  writeFileSync(path, `null\n5\n\n${line({ kind: 'run' })}${line({ time: 'x' })}${line({})}`);
  const records = store.read({ kind: 'quote' });
  assert.equal((await all(records)).length, 1);
  assert.deepEqual(records.stats.skipped.map((skip) => skip.line), [1, 2, 4, 5]);
  writeFileSync(path, line({ schemaVersion: 2 }));
  await assert.rejects(all(store.read({ kind: 'quote' })), /quote-2026-03-01\.jsonl:1: schemaVersion 2/);
});

test('BigInt stays exact above 2^64, nested, negative and in arrays', async (t) => {
  const { store, path } = setup(t);
  const big = 2n ** 64n + 1n;
  const max = 2n ** 256n - 1n;
  store.append('quote', { big, costs: { feeWei: -max }, path: [big, max], none: null, label: '123' });
  const raw = readFileSync(path, 'utf8');
  assert.ok(raw.includes('"big":"18446744073709551617"'), 'a decimal string on disk');

  const [plain] = await all(store.read({ kind: 'quote' }));
  assert.equal(plain.big, '18446744073709551617', 'not restored unless named');
  const [read] = await all(store.read({ kind: 'quote', bigints: ['big', 'costs.feeWei', 'path', 'none', 'absent.x'] }));
  assert.equal(read.big, big);
  assert.equal(read.costs.feeWei, -max);
  assert.deepEqual(read.path, [big, max]);
  assert.equal(read.none, null);
  assert.equal(read.label, '123');
});

test('restoring refuses what is not an exact integer', async (t) => {
  for (const wei of ['1.5', '1e18', '', '0x10', 1.5, 2 ** 64, true, {}]) {
    assert.throws(() => restoreBigInts({ wei }, ['wei']), /not an exact integer/);
  }
  assert.deepEqual(restoreBigInts({ wei: 5 }, ['wei']), { wei: 5n });
  const { store } = setup(t);
  store.append('quote', { wei: 'n/a' });
  await assert.rejects(all(store.read({ kind: 'quote', bigints: ['wei'] })), /jsonl:1: field "wei"/);
  assert.throws(() => store.read({ bigints: 'wei' }), /list of field names/);
});

test('append refuses values JSON would alter, and writes nothing', (t) => {
  const { dir, store } = setup(t);
  const loop = {};
  loop.self = loop;
  for (const value of [1e18, 2 ** 64, NaN, Infinity, new Map(), () => {}, Symbol('x'), new Date(NaN), loop]) {
    assert.throws(() => store.append('quote', { costs: { value } }), TypeError);
  }
  for (const record of [null, undefined, 'x', []]) assert.throws(() => store.append('quote', record), TypeError);
  assert.deepEqual(readdirSync(dir), []);
});

test('a record cannot override what the store stamps', (t) => {
  const { dir, store } = setup(t);
  for (const fields of [{ time: 'x' }, { runId: 'other' }, { kind: 'run' }, { schemaVersion: 2 }]) {
    assert.throws(() => store.append('quote', fields), /is set by the store/);
  }
  assert.deepEqual(readdirSync(dir), []);
  store.append('quote', { runId: 'run-1', kind: 'quote' });
});

test('reopening appends to the same file under a new run id', async (t) => {
  const { dir, store } = setup(t);
  store.append('run', { n: 1 });
  const options = { now: () => Date.parse(T0) };
  const again = openStore(dir, options);
  assert.match(again.runId, /^20260301T120000Z-[0-9a-f]{8}$/);
  assert.notEqual(openStore(dir, options).runId, again.runId);
  again.append('run', { n: 2 });
  assert.deepEqual((await all(again.read({ kind: 'run' }))).map(({ runId }) => runId), ['run-1', again.runId]);
});

test('records larger than a read chunk survive, and iteration can stop early', async (t) => {
  const { store } = setup(t);
  const text = 'é'.repeat(100_000);
  for (let n = 0; n < 3; n += 1) store.append('quote', { n, text });
  const records = store.read({ kind: 'quote' });
  for await (const record of records) {
    assert.equal(record.text, text);
    if (record.n === 1) break;
  }
  assert.equal(records.stats.records, 2);
});
