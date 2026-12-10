import { toPlain } from './json.mjs';

/**
 * Render rows as RFC 4180 CSV: a header line, CRLF after every line, fields quoted when they contain
 * a comma, a double quote, CR or LF, and quotes inside them doubled.
 *
 * Null, undefined and missing values are empty fields. BigInt is written as its full decimal digits, a
 * Date as ISO UTC, an object or array as JSON. Values are never altered, so text that a spreadsheet
 * would run as a formula (starting with `=`) is still that text: import untrusted names as text.
 *
 * @param {Iterable<object>} rows records; for a store use `await Array.fromAsync(store.read(...))`
 * @param {Array<string | {key: string, header?: string}>} columns fields in output order. A key is an
 *   own property of the row or else a dotted path into it (`costs.l1DataFeeWei`, `legs.0.pool`);
 *   `header` defaults to the key.
 * @returns {string} CSV text; just the header line when there are no rows
 * @throws {TypeError} if columns is empty or malformed, or a value cannot be written exactly
 */
export function toCsv(rows, columns) {
  if (!Array.isArray(columns) || columns.length === 0) throw new TypeError('toCsv: columns must be a non-empty array');
  const specs = columns.map((column) => {
    const key = typeof column === 'string' ? column : column?.key;
    if (typeof key !== 'string' || key === '') throw new TypeError('toCsv: a column is a name or {key, header}');
    return { key, header: column.header ?? key };
  });
  let csv = csvLine(specs.map(({ header }) => header));
  for (const row of rows) csv += csvLine(specs.map(({ key }) => toPlain(lookup(row, key), key)));
  return csv;
}

function lookup(row, key) {
  if (Object.hasOwn(row, key)) return row[key];
  let value = row;
  for (const part of key.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

function csvLine(values) {
  const line = values.map(csvField).join(',');
  // A lone empty field would be a blank line, which many readers skip: quote it.
  return `${line === '' ? '""' : line}\r\n`;
}

function csvField(value) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
