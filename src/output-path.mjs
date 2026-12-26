import { lstat, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute } from 'node:path';

// Writers still publish with a no-clobber link or exclusive create. This early check
// only refuses an existing target before any native or network work starts.
export async function assertNewOutput(path, { extension } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Output path must be absolute');
  if (path.includes('\0')) throw new Error('Output path contains a null byte');
  if (extension && extname(path).toLowerCase() !== '.' + extension) throw new Error(`Output extension must be .${extension}`);
  let exists = true;
  try { await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; exists = false; }
  if (exists) throw new Error('Output target already exists; overwriting is disabled');
  let parent;
  try { parent = await stat(dirname(path)); }
  catch { throw new Error('Output parent directory must exist'); }
  if (!parent.isDirectory()) throw new Error('Output parent directory must exist');
}
