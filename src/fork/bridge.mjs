import http from 'node:http';

export const HOST = '127.0.0.1';
export const CHAIN = 8453n;
export const isHash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
const isQuantity = value => typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value);
const isAddress = value => typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value);
const blockTag = snapshot => '0x' + snapshot.number.toString(16);
const stateMethods = new Map([
  ['eth_getBalance', 1], ['eth_getTransactionCount', 1],
  ['eth_getCode', 1], ['eth_getStorageAt', 2],
]);
const MAX_BODY = 64 * 1024;
const MAX_BATCH = 64;

export class ForkError extends Error {
  constructor(message, kind) {
    super(message);
    this.kind = kind;
  }
}

export function validateSnapshot(snapshot) {
  if (typeof snapshot?.number !== 'bigint' || snapshot.number < 0n ||
      snapshot.number > (1n << 64n) - 1n || !isHash(snapshot.hash)) {
    throw new ForkError('Invalid pinned block identity');
  }
  for (const field of ['timestamp', 'baseFeePerGas']) {
    if (snapshot[field] !== undefined && (typeof snapshot[field] !== 'bigint' || snapshot[field] < 0n)) {
      throw new ForkError('Invalid pinned block context');
    }
  }
  return { number: snapshot.number, hash: snapshot.hash.toLowerCase(),
    timestamp: snapshot.timestamp, baseFeePerGas: snapshot.baseFeePerGas };
}

export async function checkOrigin(request, snapshot, source, head = false) {
  let chain, header;
  const tag = head ? 'latest' : blockTag(snapshot);
  try {
    chain = await request('eth_chainId', []);
    header = await request('eth_getBlockByNumber', [tag, false]);
  } catch (error) {
    const kind = ['rpc', 'http', 'network', 'timeout', 'cap', 'protocol', 'size', 'queue'].includes(error?.kind)
      ? ' (' + error.kind + (Number.isInteger(error.status) ? ' HTTP ' + error.status : '') + ')' : '';
    throw new ForkError(source + ' chain or pinned header read failed' + kind);
  }
  if (!isQuantity(chain) || BigInt(chain) !== CHAIN) {
    throw new ForkError(source + ' chain ID is not Base 8453');
  }
  if (!isQuantity(header?.number) || BigInt(header.number) !== snapshot.number ||
      !isHash(header.hash) || header.hash.toLowerCase() !== snapshot.hash) {
    throw new ForkError(source + ' pinned block height or hash changed or is unavailable', header ? 'reorg' : undefined);
  }
  for (const field of ['timestamp', 'baseFeePerGas']) {
    if (snapshot[field] !== undefined && (!isQuantity(header[field]) || BigInt(header[field]) !== snapshot[field])) {
      throw new ForkError(source + ' pinned block context changed or is unavailable', 'stale');
    }
  }
  return header;
}

// Numeric state requests from Foundry are narrowed to canonical EIP-1898 reads.
function pinnedStateTag(tag, snapshot) {
  if (tag === 'latest' || tag === undefined || tag === blockTag(snapshot) ||
      (isHash(tag) && tag.toLowerCase() === snapshot.hash)) return true;
  if (!tag || typeof tag !== 'object' || Array.isArray(tag)) return false;
  return ((tag.requireCanonical === undefined || typeof tag.requireCanonical === 'boolean') && isHash(tag.blockHash) && tag.blockHash.toLowerCase() === snapshot.hash &&
    Object.keys(tag).every(key => key === 'blockHash' || key === 'requireCanonical'));
}

export function archiveParams(method, params, snapshot) {
  if (method === 'eth_chainId' && params.length === 0) return [];
  if (method === 'eth_getBlockByNumber' && params.length === 2 && typeof params[1] === 'boolean') {
    const height = params[0] === 'latest' ? blockTag(snapshot) : params[0];
    if (isQuantity(height) && BigInt(height) <= snapshot.number && BigInt(height) + 256n >= snapshot.number) return [height, params[1]];
  }
  if (method === 'eth_getBlockByHash' && params.length === 2 && isHash(params[0]) &&
      typeof params[1] === 'boolean' && params[0].toLowerCase() === snapshot.hash) return params;
  const index = stateMethods.get(method);
  if (index && (params.length === index || params.length === index + 1) && isAddress(params[0]) &&
      (index === 1 || (typeof params[1] === 'string' && /^0x[0-9a-f]{1,64}$/i.test(params[1]))) &&
      pinnedStateTag(params[index], snapshot)) {
    return [...params.slice(0, index), { blockHash: snapshot.hash, requireCanonical: true }];
  }
  return null;
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

function validResult(method, params, result, snapshot) {
  switch (method) {
    case 'eth_chainId':
      return isQuantity(result) && BigInt(result) === CHAIN;
    case 'eth_getBlockByNumber':
      return isQuantity(result?.number) && BigInt(result.number) === BigInt(params[0]) &&
        isHash(result.hash) && (BigInt(params[0]) !== snapshot.number ||
          result.hash.toLowerCase() === snapshot.hash);
    case 'eth_getBlockByHash':
      return isQuantity(result?.number) && BigInt(result.number) === snapshot.number &&
        isHash(result.hash) && result.hash.toLowerCase() === snapshot.hash;
    case 'eth_getCode':
      return typeof result === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(result);
    case 'eth_getStorageAt':
      return isHash(result);
    default:
      return isQuantity(result);
  }
}

async function readBody(request) {
  const parts = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > MAX_BODY) throw new Error('Body too large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

export function createArchiveReader({ client, snapshot }) {
  let closed = false;
  let active = 0;
  let failure = null;

  async function forward(item) {
    const id = item?.id;
    if (item?.jsonrpc !== '2.0' || typeof item.method !== 'string' ||
        !(typeof id === 'string' || Number.isSafeInteger(id) || id === null) ||
        (item.params !== undefined && !Array.isArray(item.params))) {
      return rpcError(null, -32600, 'Invalid request');
    }
    const params = archiveParams(item.method, item.params ?? [], snapshot);
    if (!params) {
      if (stateMethods.has(item.method)) failure ??= 'Anvil requested state outside the pinned block';
      return rpcError(id, -32601, 'Method or block reference denied by archive bridge');
    }
    if (closed || active >= MAX_BATCH) {
      failure ??= 'Archive bridge request limit reached';
      return rpcError(id, -32000, failure);
    }
    active++;
    try {
      const result = await client.request(item.method, params);
      if (!validResult(item.method, params, result, snapshot)) {
        failure ??= 'Archive RPC returned invalid pinned read evidence';
        return rpcError(id, -32000, failure);
      }
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      failure ??= error?.kind === 'cap' ? 'Invocation RPC request cap reached' :
        error?.unsupportedBlockHash === true ? 'Archive RPC refused a canonical EIP-1898 block reference' :
        'Archive read failed through the invocation RPC client';
      return rpcError(id, -32000, failure);
    } finally {
      active--;
    }
  }

  return {
    async dispatch(payload) {
      if (!Array.isArray(payload)) return forward(payload);
      if (payload.length === 0 || payload.length > MAX_BATCH) {
        return rpcError(null, -32600, 'Invalid batch length');
      }
      return Promise.all(payload.map(forward));
    },
    failure: () => failure ?? (active ? 'Archive reads were still in progress at fork completion' : null),
    close: () => { closed = true; },
  };
}

export async function startBridge({ client, snapshot, requestTimeoutMs }) {
  const reader = createArchiveReader({ client, snapshot });
  const server = http.createServer({ requestTimeout: requestTimeoutMs, headersTimeout: requestTimeoutMs },
    async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/') {
        response.writeHead(405).end();
        return;
      }
      let payload;
      try {
        payload = await readBody(request);
      } catch {
        response.writeHead(400).end();
        return;
      }
      const output = await reader.dispatch(payload);
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(output));
    });
  server.setTimeout(requestTimeoutMs, socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, HOST, resolve);
    });
  } catch {
    throw new ForkError('Archive bridge could not listen on loopback');
  }
  return {
    url: 'http://' + HOST + ':' + server.address().port,
    failure: reader.failure,
    close: () => {
      reader.close();
      return new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
