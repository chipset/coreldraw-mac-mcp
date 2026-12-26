// Loaded before every test file: keeps caches and generated palettes out of the user's Library.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'coreldraw-mcp-test-'));
process.env.CORELDRAW_CACHE_DIR ??= join(root, 'cache');
process.env.CORELDRAW_DATA_DIR ??= join(root, 'data');
