import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toCsv } from '../../src/store/index.mjs';

test('quotes commas, quotes and line breaks, and nothing else', () => {
  const rows = [{ a: 'x,y', b: 'say "hi"' }, { a: 'one\ntwo', b: 'cr\r' }, { a: ' plain ', b: 'é' }];
  assert.equal(toCsv(rows, ['a', 'b']), 'a,b\r\n"x,y","say ""hi"""\r\n"one\ntwo","cr\r"\r\n plain ,é\r\n');
});

test('writes each type exactly and leaves missing values empty', () => {
  const row = { big: 2n ** 64n + 1n, n: -0.5, zero: 0, no: false, nil: null, at: new Date(0), list: [1n, 'a'] };
  assert.equal(
    toCsv([row], ['big', 'n', 'zero', 'no', 'nil', 'gone', 'at', 'list']),
    'big,n,zero,no,nil,gone,at,list\r\n18446744073709551617,-0.5,0,false,,,1970-01-01T00:00:00.000Z,"[""1"",""a""]"\r\n',
  );
  assert.throws(() => toCsv([{ wei: 1e21 }], ['wei']), /pass a BigInt/);
});

test('columns take headers and dotted paths, and own keys win', () => {
  const rows = [{ costs: { fee: 1n }, legs: [{ pool: 'p' }] }, { 'costs.fee': 2n, costs: { fee: 3n } }];
  assert.equal(toCsv(rows, [{ key: 'costs.fee', header: 'Fee, wei' }, 'legs.0.pool', 'toString']),
    '"Fee, wei",legs.0.pool,toString\r\n1,p,\r\n2,,\r\n');
});

test('no rows gives the header, one empty field is not a blank line, bad columns throw', () => {
  assert.equal(toCsv([], ['a', 'b']), 'a,b\r\n');
  assert.equal(toCsv([{}], ['a']), 'a\r\n""\r\n');
  for (const columns of [[], undefined, 'a', [''], [{}], [null]]) assert.throws(() => toCsv([], columns), TypeError);
});
