import { spawn } from 'node:child_process';
import { ForkError } from './bridge.mjs';

const OUTPUT_LIMIT = 1024 * 1024;
const GRACE_MS = 1000;

export function deadline(promise, signal) {
  return new Promise((resolve, reject) => {
    function abort() { reject(signal.reason); }
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    Promise.resolve(promise).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

export function scope(ms, message, parent) {
  const controller = new AbortController();
  const abortParent = () => controller.abort(parent.reason);
  parent?.addEventListener('abort', abortParent, { once: true });
  if (parent?.aborted) abortParent();
  const timer = setTimeout(() => controller.abort(new ForkError(message)), ms);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abortParent);
    },
  };
}

export function childProcess(tool, args, { env = {}, onOutput } = {}) {
  const childEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
  if (process.env.FOUNDRY_SOLC !== undefined) childEnv.FOUNDRY_SOLC = process.env.FOUNDRY_SOLC;
  const child = spawn(tool, args, {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...childEnv, ...env },
  });
  let output = '';
  let stderr = '';
  let bytes = 0;
  let closed = false;
  let failure = null;
  function kill(signal) {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }

  function collect(part, stdout) {
    bytes += part.length;
    if (bytes > OUTPUT_LIMIT) {
      failure = new ForkError(tool + ' exceeded the subprocess output limit');
      kill('SIGKILL');
      return;
    }
    if (stdout) {
      output += part.toString('utf8');
      onOutput?.(output);
    } else {
      stderr += part.toString('utf8');
    }
  }
  child.stdout.on('data', part => collect(part, true));
  child.stderr.on('data', part => collect(part, false));
  const done = new Promise(resolve => {
    child.once('error', error => {
      failure = new ForkError(error.code === 'ENOENT' ? tool + ' is missing from PATH' : tool + ' could not start');
    });
    child.once('close', (code, signal) => {
      closed = true;
      resolve({ code, signal, output, stderr, failure });
    });
  });
  let stopping;
  async function stop() {
    // Also terminate any descendants remaining in the process group.
    kill('SIGTERM');
    if (!closed) {
      const grace = scope(GRACE_MS, 'Subprocess shutdown grace expired');
      try { await deadline(done, grace.signal); }
      catch { kill('SIGKILL'); }
      finally { grace.dispose(); }
    }
    kill('SIGKILL');
    if (!closed) {
      const grace = scope(GRACE_MS, 'Subprocess did not close after SIGKILL');
      try { await deadline(done, grace.signal); }
      finally {
        grace.dispose();
        if (!closed) {
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
        }
      }
    }
  }
  return { done, stop: () => stopping ??= stop() };
}
