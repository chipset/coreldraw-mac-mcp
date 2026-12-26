import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm, open, realpath, link } from 'node:fs/promises';
import { assertNewOutput } from './output-path.mjs';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const defaultHelper = fileURLToPath(new URL('../native/coreldraw-bridge', import.meta.url));

export function wrapScript(code, prefix) {
  return `(function () {\n  var envelope;\n  try {\n    var value = (function () {\n${code}\n    })();\n    envelope = {ok: true, result: value === undefined ? null : value};\n    var encoded = JSON.stringify(envelope);\n  } catch (error) {\n    var encoded = JSON.stringify({ok: false, error: String(error && error.message || error)});\n  }\n  alert(${JSON.stringify(prefix)} + encoded);\n})();\n`;
}

async function samePath(actual, expected) {
  if (typeof actual !== 'string' || !isAbsolute(actual)) return false;
  if (resolve(actual) === resolve(expected)) return true;
  try { return await realpath(actual) === await realpath(expected); }
  catch { return false; }
}

async function matchesDocument(document, selector) {
  if (!document || typeof selector !== 'string') return false;
  if (selector === document.id || selector === document.name) return true;
  if (selector.startsWith('name:')) return selector.slice(5) === document.name;
  const path = selector.startsWith('path:') ? selector.slice(5) : selector;
  return await samePath(document.fullFileName, path);
}

async function verifySave(path, result, expectedDocument, previousFile) {
  if (expectedDocument !== undefined) {
    if (!await matchesDocument(result?.sourceDocument, expectedDocument)) throw new Error('Save not verified: source document does not match the requested document selector');
    if (!Number.isInteger(result?.shapeCountBefore) || result.shapeCountBefore < 0 || result.shapeCountBefore !== result.shapeCountAfter) throw new Error('Save not verified: source document shape count changed or is missing');
    if (!await samePath(result?.document?.fullFileName, path)) throw new Error('Save not verified: returned document identity does not match the target');
  }
  const previouslyAssociated = await samePath(result?.previousFullFileName, path);
  // Mac SaveAs can silently refuse an existing target. A valid header alone
  // cannot distinguish that refusal from a racing writer's Corel document.
  if (!previousFile && previouslyAssociated) {
    throw new Error('Save not verified: document was already associated with the target before SaveAs');
  }
  if (!await samePath(result?.fullFileName, path)) {
    throw new Error('Save not verified: the active CorelDRAW document is not associated with the requested target');
  }
  if (previousFile && (!previouslyAssociated || typeof result.dirtyBefore !== 'boolean'
    || result.dirtyAfter !== false || result.saved !== result.dirtyBefore || result.alreadySaved !== !result.dirtyBefore)) {
    throw new Error('Save not verified: in-place association or modified-state report is inconsistent');
  }
  const { info, ...file } = await readCdrFile(path, 'Save not verified', !!previousFile);
  if (previousFile) {
    const changed = ['dev', 'ino', 'size', 'mtimeNs'].some(key => info[key] !== previousFile[key]);
    if (changed !== result.saved) throw new Error('Save not verified: disk change does not match the in-place save result');
  }
  return { ...result, ...file };
}

async function readCdrFile(path, message, requireSingleLink = false) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.size < 12n) throw new Error('target is missing, empty, or not a regular Corel document');
    if (requireSingleLink && info.nlink !== 1n) throw new Error('in-place save requires a CDR with a single filesystem link');
    const header = Buffer.alloc(info.size > 4096n ? 4096 : Number(info.size));
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const bytes = header.subarray(0, bytesRead);
    let fileFormat;
    if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 11).toString('ascii') === 'CDR') {
      fileFormat = 'riff-cdr';
    } else if (bytes.length >= 30 && bytes.readUInt32LE(0) === 0x04034b50 && bytes.readUInt16LE(8) === 0) {
      const nameLength = bytes.readUInt16LE(26), extraLength = bytes.readUInt16LE(28);
      const content = 30 + nameLength + extraLength;
      const mime = 'application/x-vnd.corel.zcf.draw.document+zip';
      if (bytes.subarray(30, 30 + nameLength).toString('ascii') === 'mimetype'
        && bytes.readUInt32LE(18) === mime.length && bytes.readUInt32LE(22) === mime.length
        && bytes.subarray(content, content + mime.length).toString('ascii') === mime) fileFormat = 'corel-zip';
    }
    if (!fileFormat) throw new Error('target does not have a recognized CorelDRAW document header');
    return { info, savedBytes: Number(info.size), fileFormat };
  } catch (error) {
    throw new Error(`${message}: ${error.message}`);
  } finally {
    await file?.close();
  }
}

async function verifyExport(path, result, format) {
  if (!await samePath(result?.exportedPath, path)) throw new Error('Export not verified: native output path does not match the requested staging path');
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await file.stat();
    if (!info.isFile() || info.size < (format === 'svg' ? 6 : 12)) throw new Error('output is missing, empty, or not a regular file');
    const header = Buffer.alloc(Math.min(info.size, 65536));
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const bytes = header.subarray(0, bytesRead);
    if (format === 'png') {
      if (bytes.length < 33 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.readUInt32BE(8) !== 13 || bytes.subarray(12, 16).toString('ascii') !== 'IHDR' || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) throw new Error('output has no valid PNG IHDR signature');
      let offset = 8, imageData = false, ended = false, chunks = 0;
      const chunk = Buffer.alloc(8);
      while (offset + 12 <= info.size && ++chunks <= 100000) {
        const read = await file.read(chunk, 0, 8, offset);
        if (read.bytesRead !== 8) break;
        const length = chunk.readUInt32BE(0), type = chunk.toString('ascii', 4, 8);
        if (offset + length + 12 > info.size) break;
        if (type === 'IDAT' && length) imageData = true;
        offset += length + 12;
        if (type === 'IEND') { ended = length === 0 && offset === info.size; break; }
      }
      if (!imageData || !ended) throw new Error('PNG output is incomplete: missing image data or final IEND chunk');
      return { ...result, exportedBytes: info.size, format, pixelWidth: bytes.readUInt32BE(16), pixelHeight: bytes.readUInt32BE(20) };
    }
    if (format === 'pdf') {
      const tail = Buffer.alloc(Math.min(info.size, 1024));
      await file.read(tail, 0, tail.length, info.size - tail.length);
      if (!/^%PDF-[12]\.\d/.test(bytes.toString('ascii', 0, 8)) || !tail.toString('ascii').includes('%%EOF')) throw new Error('output has no PDF header and end marker');
    } else if (format === 'svg') {
      const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
      const root = /^\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[\s\S]*?>\s*)?<svg(?:\s|\/?>)/i;
      if (!root.test(text)) throw new Error('output has no SVG root signature');
      const tail = Buffer.alloc(Math.min(info.size, 4096));
      await file.read(tail, 0, tail.length, info.size - tail.length);
      if (!/<svg\b[^>]*\/\s*>\s*$/i.test(text) && !/<\/svg\s*>\s*$/i.test(tail.toString('utf8'))) throw new Error('SVG output has no closing root element');
    } else throw new Error('unsupported export format');
    return { ...result, exportedBytes: info.size, format };
  } catch (error) { throw new Error(`Export not verified: ${error.message}`); }
  finally { await file?.close(); }
}

export class CorelBridge {
  constructor({ helper = process.env.CORELDRAW_HELPER || defaultHelper,
    bundleId = process.env.CORELDRAW_BUNDLE_ID || 'com.corel.coreldrawsuite.2021.coreldraw',
    timeoutSeconds = Number(process.env.CORELDRAW_TIMEOUT_SECONDS || 30),
    timeoutGraceMs = 3000, tempRoot = tmpdir() } = {}) {
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 120) throw new Error('CORELDRAW_TIMEOUT_SECONDS must be between 1 and 120');
    this.helper = helper; this.bundleId = bundleId; this.timeoutSeconds = timeoutSeconds;
    this.timeoutGraceMs = timeoutGraceMs; this.tempRoot = tempRoot;
    this.queue = Promise.resolve();
    this.pending = 0;
  }

  serial(action) {
    this.pending++;
    const next = this.queue.then(action).finally(() => { this.pending--; });
    this.queue = next.catch(() => {});
    return next;
  }

  async invoke(args, signal, execution = false) {
    if (signal?.aborted) throw new Error('Request cancelled before execution');
    return new Promise((resolve, reject) => {
      execFile(this.helper, args, { encoding: 'utf8', maxBuffer: 1024 * 1024,
        // Once dispatched, cancellation cannot roll back native JavaScript. Keep
        // observing the helper so the queue stays held until its terminal result.
        timeout: this.timeoutSeconds * 1000 + this.timeoutGraceMs, signal: execution ? undefined : signal,
      }, (error, stdout, stderr) => {
        if (error?.killed || error?.name === 'AbortError') {
          reject(new Error(execution
            ? 'CorelDRAW request timed out or was cancelled; the script may have already executed. Inspect the document before retrying.'
            : args[0] === 'recover'
              ? 'Bridge recovery timed out. Check CorelDRAW status to see whether the recovery record was cleared.'
              : 'CorelDRAW status request timed out or was cancelled.'));
          return;
        }
        if (error?.code === 'ENOENT') { reject(new Error('Native helper is missing. Run ./scripts/build-native.sh before starting the MCP server.')); return; }
        let response;
        try { response = JSON.parse(stdout); }
        catch { reject(new Error(`Native helper returned invalid JSON${stderr?.trim() ? ': ' + stderr.trim().slice(0, 2000) : ''}`)); return; }
        if (!response || typeof response !== 'object' || Array.isArray(response) || typeof response.ok !== 'boolean') { reject(new Error('Native helper returned an invalid response envelope')); return; }
        if (!response.ok) { reject(new Error(String(response.error || 'CorelDRAW operation failed'))); return; }
        if (error) { reject(new Error(`Native helper exited unsuccessfully: ${error.message}`)); return; }
        resolve(response);
      });
    });
  }

  status(signal) {
    return this.serial(async () => {
      const response = await this.invoke(['status', this.bundleId], signal);
      const { ok, ...status } = response;
      return status;
    });
  }

  recover(signal) {
    return this.serial(async () => {
      if (signal?.aborted) throw new Error('Request cancelled before execution');
      const response = await this.invoke(['recover', this.bundleId]);
      if (response.recoveryRequired !== false) throw new Error('Bridge recovery status could not be verified');
      return { recoveryRequired: false };
    });
  }

  run(code, { signal, savePath, expectedDocument, saveInPlace = false, exportPath, format, preview = false, onProgress } = {}) {
    const report = message => { try { onProgress?.(message); } catch {} };
    if (this.pending) report('Waiting for an earlier CorelDRAW request to finish');
    return this.serial(async () => {
      if (signal?.aborted) throw new Error('Request cancelled before execution');
      report('Running in CorelDRAW');
      // Recheck at dispatch because another request may have saved this path while queued.
      if (savePath && exportPath) throw new Error('A request cannot save and export simultaneously');
      if (exportPath && (!isAbsolute(exportPath) || !['png', 'pdf', 'svg'].includes(format))) throw new Error('Export requires an absolute path and supported format');
      let previousFile;
      if (saveInPlace) {
        if (typeof savePath !== 'string' || !isAbsolute(savePath) || !/\.cdr$/i.test(savePath) || expectedDocument !== 'path:' + savePath) {
          throw new Error('Save in place requires the exact existing CDR document ID');
        }
        previousFile = (await readCdrFile(savePath, 'Save in place refused', true)).info;
      } else if (savePath || exportPath) {
        await assertNewOutput(savePath || exportPath);
      }
      const dir = await mkdtemp(join(this.tempRoot, 'coreldraw-mcp-'));
      const prefix = `CORELDRAW_MCP_${randomUUID()}:`;
      const path = join(dir, `request-${randomUUID()}.js`);
      let exportDir;
      try {
        if (exportPath) exportDir = await mkdtemp(join(dirname(exportPath), '.coreldraw-export-'));
        const stagedPath = exportDir && join(exportDir, `output.${format}`);
        const script = stagedPath ? `var __corelOutputPath = ${JSON.stringify(stagedPath)};\n${code}` : code;
        await writeFile(path, wrapScript(script, prefix), { mode: 0o600 });
        const response = await this.invoke(['run', this.bundleId, path, prefix, String(this.timeoutSeconds)], signal, true);
        if (savePath) return await verifySave(savePath, response.result, expectedDocument, previousFile);
        if (exportPath) {
          const verified = await verifyExport(stagedPath, response.result, format);
          // link is an atomic no-clobber publication on the same filesystem.
          await link(stagedPath, exportPath);
          const { exportedPath, ...result } = verified;
          return { ...result, path: exportPath, ...(preview ? { previewPath: exportPath } : {}) };
        }
        return response.result ?? null;
      } finally {
        if (exportDir) await rm(exportDir, { recursive: true, force: true });
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
}
