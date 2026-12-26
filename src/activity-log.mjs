import { appendFile, mkdir, open, rename, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const maxLogBytes = 5 * 1024 * 1024;
const maxFieldChars = 2000;
const readTailBytes = 256 * 1024;

// CORELDRAW_ACTIVITY_LOG=off disables the log; any other value is the log path.
export function activityLogPath(env = process.env) {
  const configured = env.CORELDRAW_ACTIVITY_LOG;
  if (configured === 'off') return null;
  return configured || join(homedir(), 'Library/Logs/coreldraw-mcp/activity.jsonl');
}

function bounded(value) {
  const text = JSON.stringify(value) ?? 'null';
  return text.length <= maxFieldChars ? value : { truncated: true, preview: text.slice(0, maxFieldChars) };
}

// Raw JavaScript is recorded by digest and size; the code itself can be large and is the caller's.
function loggedArguments(tool, args) {
  if (tool === 'coreldraw_run_javascript' && typeof args?.code === 'string') {
    return { codeSha256: createHash('sha256').update(args.code).digest('hex'), codeLength: args.code.length };
  }
  if (tool === 'coreldraw_batch' && Array.isArray(args?.steps)) {
    const steps = args.steps.map(step => ({
      ...step, arguments: loggedArguments(step.tool, step.arguments),
    }));
    return bounded({ ...args, steps });
  }
  return bounded(args ?? {});
}

export function activityEntry({ tool, args, operation, startedAt, result, error, warnings }) {
  const message = error ? String(error.message || error) : undefined;
  const outcome = error ? 'error' : result?.partial === true || result?.status === 'failed' ? 'partial' : 'ok';
  return {
    time: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    tool,
    document: typeof args?.document === 'string' ? args.document : undefined,
    undoGroup: operation?.label,
    arguments: loggedArguments(tool, args),
    outcome,
    warnings: warnings?.length ? warnings : undefined,
    // Errors after dispatch can mean the drawing changed even though the call failed.
    uncertain: error ? /may have|uncertain|partial|inspect/i.test(message) : undefined,
    error: message,
    result: error ? undefined : bounded(result ?? null),
  };
}

export async function appendActivity(entry, path = activityLogPath()) {
  if (!path) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if ((await stat(path)).size > maxLogBytes) await rename(path, path.replace(/(\.jsonl)?$/, '.1.jsonl'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await appendFile(path, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

export async function readRecentActivity(limit = 50, path = activityLogPath()) {
  if (!path) return { enabled: false, entries: [] };
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return { enabled: true, path, entries: [] };
    throw error;
  }
  try {
    const { size } = await file.stat();
    const length = Math.min(size, readTailBytes);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n').filter(Boolean);
    // The first line may be cut by the tail window.
    if (length < size) lines.shift();
    const entries = [];
    for (const line of lines.slice(-limit)) {
      try {
        const entry = JSON.parse(line);
        // Older batch records may contain source text, even in a cut-off preview.
        if (entry.tool === 'coreldraw_batch') {
          entry.arguments = entry.arguments?.truncated
            ? { truncated: true }
            : loggedArguments(entry.tool, entry.arguments);
        }
        entries.push(entry);
      } catch { /* Ignore incomplete lines from an interrupted append. */ }
    }
    return { enabled: true, path, entries };
  } finally {
    await file.close();
  }
}
