import http from 'node:http';
import { ForkError } from './bridge.mjs';
import { minimumOutput } from './result.mjs';
import { scope } from './process.mjs';

export function localRequester(url, signal, timeoutMs) {
  let nextId = 0;
  return async (method, params = []) => {
    signal.throwIfAborted();
    const id = ++nextId;
    const timeout = scope(timeoutMs, 'Local Anvil request timed out', signal);
    try {
      // Use a direct loopback socket even when global fetch uses an HTTP proxy.
      const reply = await new Promise((resolve, reject) => {
        const rpc = http.request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: timeout.signal,
          agent: false,
        }, async response => {
          try {
            if (response.statusCode !== 200) throw new Error();
            const chunks = [];
            let size = 0;
            for await (const chunk of response) {
              size += chunk.length;
              if (size > 8 * 1024 * 1024) throw new Error();
              chunks.push(chunk);
            }
            resolve(JSON.parse(Buffer.concat(chunks)));
          } catch (error) {
            response.destroy();
            reject(error);
          }
        });
        rpc.on('error', reject);
        rpc.end(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });

      if (reply?.jsonrpc === '2.0' && reply.id === id && reply.error) {
        const minimum = minimumOutput(reply.error.data);
        const error = new ForkError('Local Anvil rejected ' + method, 'local-rpc-rejected');
        if (minimum) error.minimumOutput = minimum;
        throw error;
      }
      if (reply?.jsonrpc !== '2.0' || reply.id !== id || !('result' in reply)) {
        throw new Error();
      }
      return reply.result;
    } catch (error) {
      if (error instanceof ForkError) throw error;
      if (timeout.signal.aborted) {
        throw new ForkError('Local Anvil RPC request timed out for ' + method, 'local-rpc-timeout');
      }
      throw new ForkError('Local Anvil RPC request failed for ' + method, 'local-rpc-transport');
    } finally {
      timeout.dispose();
    }
  };
}
