import { randomBytes } from 'node:crypto';
import { closeSync, createReadStream, fstatSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { restoreBigInts, toPlain } from './json.mjs';

/** Version written into every line. Raise it when the meaning or shape of the envelope changes. */
export const SCHEMA_VERSION = 1;

/**
 * Every record kind, frozen.
 * - `quote`: an estimate quoted at one block
 * - `delayed_recheck`: the same candidate quoted again at a later block
 * - `fork_simulated`: a result measured on a local fork
 * - `realized_live`: live profit. This tool never trades, so the store refuses to write it and reads none
 * - `run`: one scan's blocks, requests and operating spend
 * - `preflight`: one preflight check
 * @type {readonly string[]}
 */
export const KINDS = Object.freeze(['quote', 'delayed_recheck', 'fork_simulated', 'realized_live', 'run', 'preflight']);

const ENVELOPE = ['schemaVersion', 'kind', 'runId', 'time'];
const NEWLINE = 0x0a;

/**
 * @typedef {object} ReadStats counts for one `read` call, updated while it is iterated
 * @property {number} files files opened
 * @property {number} records records yielded
 * @property {number} truncated last lines skipped because the write was cut short (no newline, not JSON)
 * @property {number} malformed other lines skipped because they are not a record of this kind, such as a
 *   cut-short line that later appends followed
 * @property {Array<{file: string, line: number, reason: 'truncated' | 'malformed'}>} skipped where they are
 */

/**
 * @typedef {object} ReadOptions
 * @property {string} [kind] one of KINDS; omitted reads every kind, one after the other in KINDS order
 * @property {string | number | Date} [since] earliest record time, inclusive
 * @property {string | number | Date} [until] record time to stop before, exclusive. Times are a Date,
 *   epoch milliseconds, `YYYY-MM-DD` (start of that UTC day) or an ISO date-time with `Z` or an offset
 * @property {(record: object) => boolean} [validate] skip invalid payloads and count them as malformed
 * @property {Iterable<string>} [bigints] fields to restore to BigInt, as `restoreBigInts` takes them
 */

/**
 * @typedef {object} Store
 * @property {string} dir directory the files are in
 * @property {string} runId id stamped on every record this store appends
 * @property {(kind: string, record: object) => object} append write one record as one line,
 *   synchronously, and return it as stored (BigInt as decimal strings). Throws, writing nothing, on an
 *   unknown kind, on `realized_live`, on a record that sets `schemaVersion`, `kind`, `runId` or `time`
 *   to something other than the store would, and on values JSON cannot hold exactly. Throws too when the
 *   disk refuses the write.
 * @property {(options?: ReadOptions) => AsyncGenerator<object> & {stats: ReadStats}} read iterate records
 *   in the order they were written. Bad options throw at the call. While iterating, a record of another
 *   schema version or a `bigints` field that is not an exact integer throws.
 */

/**
 * Open (and create if needed) a record directory.
 *
 * Each kind has one file per UTC day, `<kind>-YYYY-MM-DD.jsonl`, created by its first record. Lines are
 * only ever added. If an earlier write was cut short, the next append starts on a new line, so the
 * damage stays in the one line it hit.
 *
 * @param {string} dir directory for the files
 * @param {object} [options]
 * @param {string} [options.runId] id of this run; generated when omitted
 * @param {() => Date | number} [options.now] clock, for tests; defaults to the system clock
 * @returns {Store}
 * @example
 * const store = openStore('data');
 * store.append('quote', { blockNumber: 1n, netWei: -5n });
 * const quotes = store.read({ kind: 'quote', since: '2026-01-01', bigints: ['netWei'] });
 * for await (const quote of quotes) console.log(quote.netWei);
 * if (quotes.stats.truncated) console.warn('last line was cut short');
 */
export function openStore(dir, { runId, now = Date.now } = {}) {
  if (typeof dir !== 'string' || dir === '') throw new TypeError('openStore: dir must be a path');
  const id = runId ?? `${new Date(now()).toISOString().replace(/[-:]|\.\d+/g, '')}-${randomBytes(4).toString('hex')}`;
  if (typeof id !== 'string' || id === '') throw new TypeError('openStore: runId must be a non-empty string');
  mkdirSync(dir, { recursive: true });

  function append(kind, record) {
    checkKind(kind);
    if (kind === 'realized_live') {
      throw new Error('realized_live is never recorded: flashscan does not trade, live profit is zero');
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError('append: record must be an object');
    }
    const envelope = { schemaVersion: SCHEMA_VERSION, kind, runId: id, time: new Date(now()).toISOString() };
    const body = toPlain(record);
    for (const key of ENVELOPE) {
      if (Object.hasOwn(body, key) && body[key] !== envelope[key]) {
        throw new Error(`append: "${key}" is set by the store, record it under another name`);
      }
    }
    const line = JSON.stringify({ ...envelope, ...body });
    appendLine(join(dir, fileName(kind, envelope.time.slice(0, 10))), line);
    return JSON.parse(line);
  }

  function read({ kind, since, until, bigints = [], validate } = {}) {
    if (kind !== undefined) checkKind(kind);
    if (typeof bigints === 'string') throw new TypeError('read: bigints must be a list of field names');
    const query = {
      dir,
      kinds: (kind === undefined ? KINDS : [kind]).filter((name) => name !== 'realized_live'),
      from: since === undefined ? -Infinity : toMillis(since, 'since'),
      to: until === undefined ? Infinity : toMillis(until, 'until'),
      bigints: [...bigints], validate,
    };
    const stats = { files: 0, records: 0, truncated: 0, malformed: 0, skipped: [] };
    return Object.assign(readRecords(query, stats), { stats });
  }

  return Object.freeze({ dir, runId: id, append, read });
}

function checkKind(kind) {
  if (!KINDS.includes(kind)) throw new Error(`unknown record kind ${JSON.stringify(kind)}, expected one of ${KINDS.join(', ')}`);
}

function fileName(kind, day) {
  return `${kind}-${day}.jsonl`;
}

function toMillis(value, name) {
  let ms = NaN;
  if (typeof value === 'number' || value instanceof Date) {
    ms = Number(value);
  } else if (typeof value === 'string') {
    // Without a zone Date would read local time, and it rolls 30 February over into March.
    const day = /^(\d{4}-\d\d-\d\d)(T.+(Z|[+-]\d\d:\d\d))?$/.exec(value)?.[1];
    const midnight = day ? Date.parse(`${day}T00:00:00Z`) : NaN;
    if (!Number.isNaN(midnight) && new Date(midnight).toISOString().startsWith(day)) ms = Date.parse(value);
  }
  if (Number.isNaN(ms)) throw new TypeError(`read: ${name} must be a Date, epoch ms, YYYY-MM-DD or ISO time with a zone`);
  return ms;
}

/** Append one line with a single write, first closing a line that an earlier write left unfinished. */
function appendLine(path, line) {
  const fd = openSync(path, 'a+');
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1, NEWLINE);
    if (size > 0) readSync(fd, last, 0, 1, size - 1);
    const bytes = Buffer.from(`${last[0] === NEWLINE ? '' : '\n'}${line}\n`);
    const written = writeSync(fd, bytes);
    if (written !== bytes.length) throw new Error(`${path}: only ${written} of ${bytes.length} bytes written, is the disk full?`);
  } finally {
    closeSync(fd);
  }
}

async function* readRecords({ dir, kinds, from, to, bigints, validate }, stats) {
  const names = readdirSync(dir).sort();
  for (const kind of kinds) {
    for (const name of names) {
      const day = name.slice(kind.length + 1, -'.jsonl'.length);
      if (!/^\d{4}-\d\d-\d\d$/.test(day) || name !== fileName(kind, day)) continue;
      const start = Date.parse(day);
      if (start >= to || start + 86_400_000 <= from) continue;
      stats.files += 1;
      let number = 0;
      for await (const { text, complete } of readLines(join(dir, name))) {
        number += 1;
        if (text === '') continue;
        const record = parseRecord(text, kind);
        if (!record) {
          const reason = complete ? 'malformed' : 'truncated';
          stats[reason] += 1;
          stats.skipped.push({ file: name, line: number, reason });
          continue;
        }
        if (record.schemaVersion !== SCHEMA_VERSION) {
          throw new Error(`${name}:${number}: schemaVersion ${record.schemaVersion}, this version reads ${SCHEMA_VERSION}`);
        }
        const time = Date.parse(record.time);
        if (time < from || time >= to) continue;
        try {
          restoreBigInts(record, bigints);
          if (validate && !validate(record)) throw new TypeError('invalid record payload');
        } catch (error) {
          if (validate) {
            stats.malformed += 1;
            stats.skipped.push({ file: name, line: number, reason: 'malformed' });
            continue;
          }
          throw new TypeError(`${name}:${number}: ${error.message}`, { cause: error });
        }
        stats.records += 1;
        yield record;
      }
    }
  }
}

/** The record on a line, or undefined when the line is not a record of this kind. */
function parseRecord(text, kind) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return undefined;
  }
  const valid = record?.kind === kind && Number.isInteger(record.schemaVersion) && !Number.isNaN(Date.parse(record.time));
  return valid ? record : undefined;
}

/** Lines of a file; `complete` is false for text after the last newline. */
async function* readLines(path) {
  let pending = [];
  for await (const chunk of createReadStream(path)) {
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      yield { text: Buffer.concat([...pending, chunk.subarray(start, end)]).toString(), complete: true };
      pending = [];
      start = end + 1;
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  if (pending.length > 0) yield { text: Buffer.concat(pending).toString(), complete: false };
}
