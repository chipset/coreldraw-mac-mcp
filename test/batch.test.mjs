import './support/isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildOperation, tools } from '../src/tools.mjs';

const js = code => ({ tool: 'coreldraw_run_javascript', arguments: { code } });
const native = operation => vm.runInNewContext(`(function(){${operation.code}\n})()`, { JSON });

test('a batch runs its steps in one script and stops at the first failure', async () => {
  const operation = await buildOperation('coreldraw_batch', { steps: [js('return 1;'), js("throw new Error('boom');"), js('return 3;')] });
  const raw = native(operation);
  assert.equal(raw.steps.length, 2, 'the third step did not run');
  const result = await operation.finish(raw);
  assert.deepEqual(result.steps.map(s => [s.step, s.ok, s.result ?? s.error ?? null, s.skipped ?? false]),
    [[1, true, 1, false], [2, false, 'boom', false], [3, false, null, true]]);
  assert.deepEqual([result.completed, result.total, result.partial], [1, 3, true]);
});

test('a batch can keep going after a failure, and each step keeps its own scope', async () => {
  const operation = await buildOperation('coreldraw_batch', { stopOnError: false, steps: [
    js('var x = 1; return x;'), js("throw new Error('no');"), js("return typeof x;"),
  ] });
  const result = await operation.finish(native(operation));
  assert.deepEqual(result.steps.map(s => s.ok), [true, false, true]);
  assert.equal(result.steps[2].result, 'undefined');
  const clean = await buildOperation('coreldraw_batch', { steps: [js('return 1;')] });
  assert.equal((await clean.finish(native(clean))).partial, false);
});

test('a batch uses each tool’s checks, finishers and Undo groups', async () => {
  const operation = await buildOperation('coreldraw_batch', { steps: [
    { tool: 'coreldraw_create_rectangle', arguments: { document: 'name:Art', x: 0, y: 0, width: 5, height: 5 } },
    { tool: 'coreldraw_create_ellipse', arguments: { document: 'name:Art', x: 0, y: 0, width: 5, height: 5 } },
  ] });
  assert.match(operation.code, /BeginCommandGroup\("MCP rectangle"\)[\s\S]*BeginCommandGroup\("MCP ellipse"\)/);
  assert.ok(operation.timeoutSeconds >= 30 && operation.timeoutSeconds <= 120);
  await assert.rejects(buildOperation('coreldraw_batch', { steps: [{ tool: 'coreldraw_create_rectangle', arguments: { x: 0 } }] }), /Step 1 \(coreldraw_create_rectangle\): Missing argument/);
  const doubled = await buildOperation('coreldraw_batch', { steps: [{ tool: 'coreldraw_list_fonts', arguments: { refresh: true } }] });
  const result = await doubled.finish({ steps: [{ ok: true, result: { fonts: ['Arial'] } }] });
  assert.deepEqual(result.steps[0].result.fonts, ['Arial'], 'the font finisher ran');
});

test('tools that need their own call cannot be batched', async () => {
  for (const step of [
    { tool: 'coreldraw_status' }, { tool: 'coreldraw_batch', arguments: { steps: [js('return 1;')] } },
    { tool: 'coreldraw_export_file', arguments: { path: '/tmp/nope-batch.png', format: 'png' } },
    { tool: 'coreldraw_save_as', arguments: { document: 'name:Art', path: '/tmp/nope-batch.cdr' } },
  ]) await assert.rejects(buildOperation('coreldraw_batch', { steps: [step] }), /cannot|batch cannot/, step.tool);
  await assert.rejects(buildOperation('coreldraw_batch', { steps: [{ tool: 'coreldraw_nope' }] }), /Unknown tool/);
  assert.equal(tools.find(t => t.name === 'coreldraw_batch').annotations.readOnlyHint, false);
});
