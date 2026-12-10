/**
 * Copy a value into plain JSON data without losing anything silently.
 * BigInt becomes a decimal string. What JSON would round, blank or drop without a word (NaN,
 * integers a double cannot hold exactly, Map, Set, functions, cycles) throws a TypeError instead.
 * `undefined` object members are left out and `undefined` array items become null, as in JSON.
 *
 * @param {unknown} value
 * @param {string} [path] where the value sits, for error messages
 * @param {object[]} [parents] objects being copied, to detect cycles
 * @returns {unknown} JSON-safe copy
 */
export function toPlain(value, path = 'record', parents = []) {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`${path}: ${value} is not representable in JSON`);
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new TypeError(`${path}: integer ${value} is beyond exact Number range, pass a BigInt`);
      }
      return value;
    case 'object':
      break;
    default:
      throw new TypeError(`${path}: cannot store a ${typeof value}`);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError(`${path}: invalid Date`);
    return value.toISOString();
  }
  if (parents.includes(value)) throw new TypeError(`${path}: circular reference`);
  const within = [...parents, value];
  if (Array.isArray(value)) {
    return Array.from(value, (item, i) => toPlain(item, `${path}[${i}]`, within) ?? null);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) {
    throw new TypeError(`${path}: cannot store a ${value.constructor?.name ?? 'class instance'}, pass a plain object`);
  }
  // No prototype, so a "__proto__" key is copied like any other.
  const copy = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    const plain = toPlain(item, `${path}.${key}`, within);
    if (plain !== undefined) copy[key] = plain;
  }
  return copy;
}

/**
 * Turn named fields of a parsed record back into BigInt, in place.
 *
 * A field is a key or a dotted path. Arrays on the way are walked item by item, so `legs.amountOut`
 * covers every leg, and a field that holds an array of amounts has each item restored. Absent and null
 * fields are left alone. Decimal strings and exact integers convert; anything else throws, because an
 * amount that is not an exact integer must not be used as one.
 *
 * @template {object} T
 * @param {T} record record as read from JSON
 * @param {Iterable<string>} fields keys or dotted paths, e.g. `['netWei', 'costs.l1DataFeeWei']`
 * @returns {T} the same record
 * @throws {TypeError} if a named field holds something other than an exact integer
 */
export function restoreBigInts(record, fields) {
  for (const field of fields) restorePath(record, field.split('.'), field);
  return record;
}

function restorePath(node, [key, ...rest], field) {
  if (Array.isArray(node)) {
    for (const item of node) restorePath(item, [key, ...rest], field);
  } else if (node !== null && typeof node === 'object' && Object.hasOwn(node, key)) {
    if (rest.length > 0) restorePath(node[key], rest, field);
    else node[key] = toBigInt(node[key], field);
  }
}

function toBigInt(value, field) {
  if (value === null || value === undefined || typeof value === 'bigint') return value;
  if (Array.isArray(value)) return value.map((item) => toBigInt(item, field));
  if (Number.isSafeInteger(value) || (typeof value === 'string' && /^-?\d+$/.test(value))) return BigInt(value);
  throw new TypeError(`field "${field}" holds ${JSON.stringify(value)}, not an exact integer`);
}
