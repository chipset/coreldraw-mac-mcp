import { open, readdir, mkdtemp, mkdir, link, unlink, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateJob, encodeGPGL } from './job.mjs';
import { sendBytes, validateTarget } from './transport.mjs';
import { assertNewOutput } from '../src/output-path.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const maxJobBytes = 2 * 1024 * 1024;
const execute = promisify(execFile);

async function processStart(pid) {
  try {
    const { stdout } = await execute('/bin/ps', ['-p', String(pid), '-o', 'lstart='],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 2000, maxBuffer: 4096 });
    return stdout.trim() || null;
  } catch (error) {
    if (error.code === 1) return null;
    throw new Error('Cannot verify sender process identity: ' + error.message);
  }
}

export const assertNewPath = path => assertNewOutput(path);

export async function writeNewFile(path, data) {
  await assertNewPath(path);
  const dir = await mkdtemp(join(dirname(path), '.graphtec-write-'));
  try {
    const file = await open(join(dir, 'output'), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try { await file.writeFile(data); await file.sync(); }
    finally { await file.close(); }
    // link refuses an existing target, so a racing writer is never overwritten.
    await link(join(dir, 'output'), path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return { path, bytes: Buffer.byteLength(data) };
}

export async function saveJob(path, job) {
  validateJob(job);
  const bytes = Buffer.from(JSON.stringify(job));
  await writeNewFile(path, bytes);
  return { path, job, sha256: hash(bytes) };
}

export async function inspectJob(path) {
  if (typeof path !== 'string' || !path) throw new Error('A job file is required');
  const full = resolve(path);
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let data;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxJobBytes) throw new Error('Job must be a regular file of at most 2 MiB');
    // Read one byte past the reported size to detect a file growing underneath us.
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new Error('Job size changed during inspection; reopen it before retrying');
    data = buffer.subarray(0, length);
  } finally {
    await file.close();
  }
  let job;
  try { job = JSON.parse(data.toString('utf8')); }
  catch { throw new Error('Job file is not valid JSON'); }
  validateJob(job);
  const frame = job.registration.frame;
  return {
    path: full, job, sha256: hash(data), hardwareVerified: false,
    summary: {
      pathCount: job.paths.length,
      pointCount: job.paths.reduce((count, path) => count + path.points.length, 0),
      feedSpanMm: frame.top - frame.bottom,
      crossfeedSpanMm: frame.right - frame.left,
    },
  };
}

export function planJobProgram(inspected, stepMm) {
  const program = encodeGPGL(inspected.job, { stepMm });
  return { ...program, sha256: inspected.sha256, programSha256: hash(program.data), hardwareVerified: false, completionVerified: false };
}

const defaultStateDir = () => process.env.GRAPHTEC_SENDER_STATE_DIR || join(homedir(), 'Library/Caches/GraphtecSender');

function canonicalAddress(address) {
  if (typeof address !== 'string') return null;
  if (net.isIPv4(address)) return address;
  if (!net.isIPv6(address)) return null;
  // Keep the interface on link-local addresses. SocketAddress omits the zone.
  const [ip, zone] = address.split('%');
  const canonical = new net.SocketAddress({ address: ip, family: 'ipv6' }).address;
  if (canonical.startsWith('::ffff:') && net.isIPv4(canonical.slice(7))) return canonical.slice(7);
  return zone ? `${canonical}%${zone}` : canonical;
}

async function resolveAddresses(host, timeoutMs) {
  const literal = canonicalAddress(host);
  if (literal) return [literal];
  let timer;
  try {
    const records = await Promise.race([
      lookup(host, { all: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('address lookup timed out')), timeoutMs);
      }),
    ]);
    const addresses = records.map(record => canonicalAddress(record.address));
    if (!addresses.length || addresses.includes(null)) throw new Error('no usable address');
    return addresses;
  } catch (error) {
    throw new Error(`Cannot resolve cutter host ${host}: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
}

async function sendTarget(options, recovery = false) {
  const { host, port, timeoutMs } = validateTarget(options);
  const stateDir = options.stateDir ?? defaultStateDir();
  if (typeof stateDir !== 'string' || !stateDir.startsWith('/')) throw new Error('Send state directory must be absolute');
  let addresses, lookupError;
  try { addresses = await resolveAddresses(host, timeoutMs); }
  catch (error) {
    // Recovery of a pre-upgrade, hostname-keyed record can work offline.
    if (!recovery) throw error;
    addresses = [];
    lookupError = error;
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const statePath = key => join(stateDir, hash(JSON.stringify([key, port])) + '.send.json');
  const address = addresses[0];
  const primary = address ? statePath(address) : null;
  const legacy = statePath(host);
  return { stateDir, host, port, address, addresses, primary, legacy, lookupError };
}

export async function sendStatePath(options) {
  return (await sendTarget(options)).primary;
}

// Serialize the brief record scan/claim and scan/recovery transactions. Never
// unlink the Darwin lock inode: the kernel releases O_EXLOCK on exit or crash.
async function withStateLock(stateDir, action) {
  const darwin = process.platform === 'darwin';
  const path = join(stateDir, darwin ? '.send-state.lock' : '.send-state.busy');
  // Darwin <sys/fcntl.h>: Node does not export O_EXLOCK. Other platforms
  // use exclusive creation and fail closed if a crash leaves the guard behind.
  const lockFlag = darwin ? 0x20 : constants.O_EXCL;
  let guard;
  try {
    guard = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW | lockFlag, 0o600);
  } catch (error) {
    if (['EAGAIN', 'EWOULDBLOCK', 'EEXIST'].includes(error.code)) {
      throw new Error('Send state is busy. Another send or recovery may be in progress.');
    }
    throw error;
  }
  try {
    if (!(await guard.stat()).isFile()) throw new Error('Invalid send-state lock file');
    return await action();
  } finally {
    await guard.close();
    if (!darwin) await unlink(path);
  }
}

async function readRecord(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 8192) throw new Error('Invalid send state record');
    const input = await file.readFile('utf8');
    let record;
    try { record = JSON.parse(input); }
    catch { record = null; }
    return { path, record, mtimeMs: info.mtimeMs };
  } finally { await file.close(); }
}

async function matchingRecords(target, recovering) {
  const matches = [];
  for (const file of await readdir(target.stateDir)) {
    if (!/^[a-f0-9]{64}\.send\.json$/.test(file)) continue;
    const path = join(target.stateDir, file);
    const entry = await readRecord(path);
    if (!entry) continue;
    const { record } = entry;
    if (path === target.primary || path === target.legacy) {
      matches.push(entry);
      continue;
    }
    if (Number.isInteger(record?.port) && record.port !== target.port) continue;
    const address = canonicalAddress(record?.address ?? record?.host);
    if (address && (recovering ? target.address === address : target.addresses.includes(address))) {
      matches.push(entry);
      continue;
    }
    // A DNS lookup today cannot prove which device accepted an old send.
    // Block on the same port until the operator clears the original record.
    const oldHost = typeof record?.host === 'string' ? record.host : null;
    if (!recovering && (!address || oldHost?.toLowerCase() === target.host.toLowerCase())) {
      const previous = address ?? oldHost ?? path;
      throw new Error(`Previous uncertain send for ${previous}. Inspect that cutter and recover using its original host and port.`);
    }
  }
  return matches;
}

async function assertRecoverable({ record, mtimeMs }) {
  if (!record && Date.now() - mtimeMs < 120000) {
    throw new Error('Send state is incomplete or recent; wait 120 seconds before acknowledged recovery');
  }
  if (record && Number.isInteger(record.pid) && record.pid > 0) {
    const start = await processStart(record.pid);
    if (start) {
      const saved = Date.parse(record.startedAt), actual = Date.parse(start + ' UTC');
      // A live process with this pid is only a different process if its start time differs.
      const reused = typeof record.processStartedAt === 'string'
        ? record.processStartedAt !== start
        : Number.isFinite(saved) && Number.isFinite(actual) && actual > saved + 2000;
      if (!reused) throw new Error('The sender process is still running; wait for it to finish before recovery');
    }
  }
}

export async function clearSendState(options) {
  if (options.acknowledgeUncertain !== true) throw new Error('Acknowledge that the cutter has been inspected and its job buffer cleared before clearing uncertain state');
  const target = await sendTarget(options, true);
  const cleared = await withStateLock(target.stateDir, async () => {
    const entries = await matchingRecords(target, true);
    if (!entries.length && target.lookupError) throw target.lookupError;
    for (const entry of entries) await assertRecoverable(entry);
    for (const { path } of entries) await unlink(path);
    return entries.length > 0;
  });
  return cleared
    ? { cleared: true, message: 'Interrupted send record cleared; this does not undo any cutting' }
    : { cleared: false, message: 'No interrupted send record exists' };
}

export async function sendJob(options) {
  if (options.aligned !== true || options.panelMatched !== true || options.verifyDevice !== true) {
    throw new Error('Confirm four-point alignment, matching GP-GL panel mode/step and verified target device before sending');
  }
  const inspected = await inspectJob(options.jobPath);
  if (typeof options.sha256 !== 'string' || options.sha256.toLowerCase() !== inspected.sha256) {
    throw new Error('Job SHA256 changed or does not match the inspected job; reopen and inspect it before sending');
  }
  const encoded = planJobProgram(inspected, options.stepMm ?? 0.025);
  const target = await sendTarget(options);
  const blocked = new Error('A previous in-flight or uncertain send exists for this target. Inspect the cutter before clearing its interrupted-send state.');
  const record = {
    pid: process.pid, processStartedAt: await processStart(process.pid), status: 'in-flight',
    host: options.host, address: target.address, port: target.port, sha256: inspected.sha256, startedAt: new Date().toISOString(),
  };
  try {
    await withStateLock(target.stateDir, async () => {
      if ((await matchingRecords(target, false)).length) throw blocked;
      await writeNewFile(target.primary, JSON.stringify(record));
    });
  } catch (error) {
    if (error.code === 'EEXIST' || /already exists/.test(error.message)) throw blocked;
    throw error;
  }
  let delivered = false;
  try {
    // Connect to the address that was locked, not a fresh lookup of the name.
    const result = await sendBytes({ ...options, host: target.address, data: encoded.data });
    delivered = true;
    await unlink(target.primary);
    return {
      ...result, host: options.host, sha256: inspected.sha256, programSha256: encoded.programSha256,
      stepMm: encoded.stepMm, pathCount: encoded.pathCount, pointCount: encoded.pointCount,
    };
  } catch (error) {
    if (delivered) error.mayHaveSent = true;
    if (!error.mayHaveSent) await unlink(target.primary).catch(() => {});
    else { error.recoveryRequired = true; error.statePath = target.primary; }
    throw error;
  }
}
