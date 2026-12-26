import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertNewOutput } from '../src/output-path.mjs';
import { defineTool } from '../src/tool-schema.mjs';
import { validateSchema } from '../src/tools.mjs';

test('new outputs must be absolute, absent and inside an existing directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'output-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'taken.pdf'), 'x');
  await assert.rejects(assertNewOutput('relative.pdf'), /absolute/);
  await assert.rejects(assertNewOutput(join(dir, 'a\0.pdf')), /null byte/);
  await assert.rejects(assertNewOutput(join(dir, 'out.png'), { extension: 'pdf' }), /\.pdf/);
  await assert.rejects(assertNewOutput(join(dir, 'taken.pdf')), /already exists/);
  await assert.rejects(assertNewOutput(join(dir, 'missing', 'out.pdf')), /parent directory/);
  await assert.doesNotReject(assertNewOutput(join(dir, 'OUT.PDF'), { extension: 'pdf' }));
});

test('a symlinked parent directory is accepted, as with /tmp on macOS', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'output-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'real'));
  await symlink(join(dir, 'real'), join(dir, 'alias'));
  await assert.doesNotReject(assertNewOutput(join(dir, 'alias', 'job.json')));
});

test('shared tool definitions keep read-only tools idempotent and non-destructive', () => {
  assert.deepEqual(defineTool('a', 'd', {}, [], { readOnly: true }).annotations,
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(defineTool('b', 'd').annotations,
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  assert.equal(defineTool('c', 'd', {}, [], { destructive: false }).annotations.destructiveHint, false);
});

test('schema validation names the expected type and supports type lists', () => {
  assert.throws(() => validateSchema({ type: 'string' }, 3, 'x'), /x must be a string/);
  assert.throws(() => validateSchema({ type: 'integer' }, 1.5, 'x'), /x must be an integer/);
  assert.throws(() => validateSchema({ type: 'number' }, Infinity, 'x'), /finite number/);
  assert.doesNotThrow(() => validateSchema({ type: ['string', 'null'] }, null, 'x'));
  assert.throws(() => validateSchema({ type: ['string', 'null'] }, 1, 'x'), /a string or a null/);
});
