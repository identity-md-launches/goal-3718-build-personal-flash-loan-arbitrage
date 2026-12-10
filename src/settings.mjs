import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const FIELDS = Object.freeze([
  'rpcUrl', 'requestsPerSecond', 'maxConcurrentRequests', 'requestTimeoutMs',
  'maxAttempts', 'retryBaseDelayMs', 'retryMaxDelayMs', 'maxRequestsPerRun',
  'loanSizesWeth', 'minNetMarginWeth', 'registryPath', 'dataDirectory',
  'recheckBlockOffsets', 'maxSnapshotAgeSeconds', 'gasSafetyMarginBps',
  'l1FeeSafetyMarginBps', 'priorityFee', 'rpcUsdPerRequest',
]);

export class SettingsError extends Error {
  constructor(message) { super(message); this.name = 'SettingsError'; }
}

function invalid(name, reason) { throw new SettingsError(`${name}: ${reason}`); }
function object(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(name, 'must be an object');
  return value;
}
function exactKeys(value, keys, name) {
  for (const key of Object.keys(value)) if (!keys.includes(key)) invalid(name, 'unknown field');
  for (const key of keys) if (!Object.hasOwn(value, key)) invalid(name, `missing field ${key}`);
}
function integer(value, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(name, `must be an integer from ${min} to ${max}`);
  return value;
}
function amount(value, name, decimals, positive) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) invalid(name, 'must be a canonical decimal string');
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > decimals) invalid(name, `must have at most ${decimals} fractional digits`);
  const scaled = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((fraction + '0'.repeat(decimals)).slice(0, decimals) || '0');
  if (positive && scaled === 0n) invalid(name, 'must be positive');
  return scaled;
}
function path(value, name, cwd) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) invalid(name, 'must be a nonempty path');
  return resolve(cwd, value);
}
function rpcUrl(value) {
  if (typeof value !== 'string' || value.trim() !== value || value === '') invalid('rpcUrl', 'must be an HTTP(S) URL');
  let url;
  try { url = new URL(value); } catch { invalid('rpcUrl', 'must be an HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) invalid('rpcUrl', 'must be an HTTP(S) URL');
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(host)) invalid('rpcUrl', 'HTTP is allowed only on loopback');
  return value;
}

/** Load the complete owner configuration and normalize monetary amounts exactly. */
export async function loadSettings({ configPath = 'config/config.example.json', env = process.env, cwd = process.cwd() } = {}) {
  const file = path(configPath, 'configPath', cwd);
  let source;
  try { source = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { throw new SettingsError(error instanceof SyntaxError ? 'config: invalid JSON' : 'config: cannot read selected file'); }
  object(source, 'config'); exactKeys(source, FIELDS, 'config');
  const settings = { ...source };
  settings.rpcUrl = rpcUrl(typeof env?.BASE_RPC_URL === 'string' && env.BASE_RPC_URL !== '' ? env.BASE_RPC_URL : source.rpcUrl);
  // Match the RPC client's supported range before opening the journal.
  for (const [key, max] of Object.entries({
    requestsPerSecond: 1_000_000, maxConcurrentRequests: 1024, requestTimeoutMs: 300_000,
    maxAttempts: 20, retryBaseDelayMs: 300_000, retryMaxDelayMs: 300_000,
    maxRequestsPerRun: 1_000_000, maxSnapshotAgeSeconds: Math.floor(Number.MAX_SAFE_INTEGER / 1000),
  })) integer(settings[key], key, { max });
  for (const key of ['gasSafetyMarginBps', 'l1FeeSafetyMarginBps']) integer(settings[key], key, { min: 0 });
  if (settings.retryBaseDelayMs > settings.retryMaxDelayMs) invalid('retryBaseDelayMs', 'must not exceed retryMaxDelayMs');
  if (!Array.isArray(source.loanSizesWeth) || source.loanSizesWeth.length === 0) invalid('loanSizesWeth', 'must be a nonempty array');
  settings.loanSizesWei = source.loanSizesWeth.map((x, i) => amount(x, `loanSizesWeth[${i}]`, 18, true));
  if (new Set(settings.loanSizesWei.map(String)).size !== settings.loanSizesWei.length) invalid('loanSizesWeth', 'duplicate size');
  delete settings.loanSizesWeth;
  settings.minNetMarginWei = amount(source.minNetMarginWeth, 'minNetMarginWeth', 18, false);
  delete settings.minNetMarginWeth;
  if (!Array.isArray(source.recheckBlockOffsets) || source.recheckBlockOffsets.length === 0) invalid('recheckBlockOffsets', 'must be a nonempty array');
  source.recheckBlockOffsets.forEach((value, i) => {
    integer(value, `recheckBlockOffsets[${i}]`);
    if (i > 0 && value <= source.recheckBlockOffsets[i - 1]) invalid('recheckBlockOffsets', 'must be strictly increasing');
  });
  object(source.priorityFee, 'priorityFee'); exactKeys(source.priorityFee, ['mode', 'wei'], 'priorityFee');
  if (source.priorityFee.mode !== 'fixed') invalid('priorityFee.mode', 'must be fixed');
  if (typeof source.priorityFee.wei !== 'string' || !/^(?:0|[1-9]\d*)$/.test(source.priorityFee.wei)) invalid('priorityFee.wei', 'must be a canonical nonnegative integer string');
  settings.priorityFee = { mode: 'fixed', wei: BigInt(source.priorityFee.wei) };
  settings.rpcNanoUsdPerRequest = source.rpcUsdPerRequest === null ? null : amount(source.rpcUsdPerRequest, 'rpcUsdPerRequest', 9, false);
  delete settings.rpcUsdPerRequest;
  settings.registryPath = path(source.registryPath, 'registryPath', cwd);
  settings.dataDirectory = path(source.dataDirectory, 'dataDirectory', cwd);
  return settings;
}
