import net from 'node:net';

const chunkBytes = 16 * 1024;

export function validateTarget(options) {
  const { host, port = 9100, timeoutMs = 5000, stallTimeoutMs = 60000 } = options;
  const hostname = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;
  if (typeof host !== 'string' || host.length > 253 || host !== host.trim() || (!net.isIP(host) && !hostname.test(host))) {
    throw new Error('Enter a cutter IP address or hostname without a URL or path');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be an integer from 1 to 65535');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 50 || timeoutMs > 30000) throw new Error('Connection timeout must be 50–30000 ms');
  if (!Number.isFinite(stallTimeoutMs) || stallTimeoutMs < 1000 || stallTimeoutMs > 600000) throw new Error('Send stall timeout must be 1000–600000 ms');
  return { host, port, timeoutMs, stallTimeoutMs };
}

// Without data this is a reachability probe that sends zero bytes.
function transfer(options, data) {
  const { host, port, timeoutMs, stallTimeoutMs } = validateTarget(options);
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(new Error('Cancelled before connection; no job was sent'));
  return new Promise((resolve, reject) => {
    let settled = false, mayHaveSent = false;
    const socket = net.createConnection({ host, port });
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (error) {
        error.mayHaveSent = mayHaveSent;
        socket.destroy();
        reject(error);
        return;
      }
      socket.destroySoon();
      resolve(data
        ? { status: 'delivered-to-socket', host, port, bytes: data.length, completionVerified: false, hardwareVerified: false }
        : { reachable: true, host, port, deviceIdentityVerified: false, transport: 'tcp',
          message: 'TCP connection only; cutter identity and status are not verified. No commands were sent.' });
    };
    const cancel = () => finish(new Error(mayHaveSent
      ? 'Cancelled after dispatch; some or all bytes may have reached the cutter. Inspect it before another send.'
      : 'Cancelled before dispatch; no job was sent'));
    let timer = setTimeout(() => finish(new Error('Connection timed out before dispatch; no job was sent')), timeoutMs);
    // A slow receiver can exert backpressure. A completed chunk is local write progress.
    const progress = () => {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error(`Send stalled after dispatch: no write completed for ${stallTimeoutMs} ms; delivery is uncertain. Inspect the cutter before another send.`)), stallTimeoutMs);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const failed = error => finish(new Error('Connection failed: ' + error.message
      + (mayHaveSent ? '; delivery may be partial. Inspect the cutter before another send.' : '')));
    const ended = error => error ? failed(error) : finish();
    socket.once('error', failed);
    socket.once('connect', () => {
      if (settled) return;
      if (signal?.aborted) { cancel(); return; }
      socket.setNoDelay(true);
      if (!data) { socket.end(ended); return; }
      mayHaveSent = true;
      progress();
      let offset = 0;
      const next = () => {
        if (settled) return;
        if (offset >= data.length) { socket.end(ended); return; }
        const chunk = data.subarray(offset, offset += chunkBytes);
        socket.write(chunk, error => {
          if (error) { failed(error); return; }
          progress();
          next();
        });
      };
      next();
    });
    socket.once('close', () => {
      if (!settled) finish(new Error(mayHaveSent ? 'Connection closed during dispatch; delivery is uncertain.' : 'Connection closed before dispatch'));
    });
  });
}

export async function probeCutter(options) {
  return transfer(options);
}

export async function sendBytes(options) {
  if (!Buffer.isBuffer(options.data) || options.data.length === 0 || options.data.length > 2 * 1024 * 1024) {
    throw new Error('Job payload must be a nonempty Buffer of at most 2 MiB');
  }
  return transfer(options, options.data);
}
