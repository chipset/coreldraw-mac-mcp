import { open, lstat, mkdtemp, mkdir, link, unlink, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateJob, encodeGPGL } from './job.mjs';
import { sendBytes } from './transport.mjs';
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

// Lock on the resolved address so a hostname and its IP share one in-flight record.
// Records written before address resolution were keyed on the host as typed; keep
// honoring those so an upgrade cannot bypass an uncertain earlier send.
async function sendTarget({ host, port = 9100, stateDir = defaultStateDir() }) {
  if (typeof stateDir !== 'string' || !stateDir.startsWith('/')) throw new Error('Send state directory must be absolute');
  let address = host;
  if (typeof host === 'string' && !net.isIP(host)) {
    try { address = (await lookup(host)).address; }
    catch (error) { throw new Error(`Cannot resolve cutter host ${host}: ${error.message}`); }
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const statePath = key => join(stateDir, hash(JSON.stringify([key, port])) + '.send.json');
  const primary = statePath(address);
  const legacy = statePath(host);
  return { address, port, primary, paths: primary === legacy ? [primary] : [primary, legacy] };
}

export async function sendStatePath(options) {
  return (await sendTarget(options)).primary;
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function clearRecord(path) {
  let record, info;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      info = await file.stat();
      if (!info.isFile() || info.size > 8192) throw new Error('Invalid send state record');
      try { record = JSON.parse(await file.readFile('utf8')); }
      catch {
        // The sender may still be writing a fresh record.
        if (Date.now() - info.mtimeMs < 120000) throw new Error('Send state is incomplete or recent; wait 120 seconds before acknowledged recovery');
        record = {};
      }
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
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
  await unlink(path);
  return true;
}

export async function clearSendState(options) {
  if (options.acknowledgeUncertain !== true) throw new Error('Acknowledge that the cutter has been inspected and its job buffer cleared before clearing uncertain state');
  const { paths } = await sendTarget(options);
  let cleared = false;
  for (const path of paths) if (await clearRecord(path)) cleared = true;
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
  for (const path of target.paths.slice(1)) if (await exists(path)) throw blocked;
  const record = {
    pid: process.pid, processStartedAt: await processStart(process.pid), status: 'in-flight',
    host: options.host, address: target.address, port: target.port, sha256: inspected.sha256, startedAt: new Date().toISOString(),
  };
  try { await writeNewFile(target.primary, JSON.stringify(record)); }
  catch (error) {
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
