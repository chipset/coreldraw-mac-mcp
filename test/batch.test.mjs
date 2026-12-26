import './support/isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildOperation, tools } from '../src/tools.mjs';
import { activityEntry } from '../src/activity-log.mjs';

const js = code => ({ tool: 'coreldraw_run_javascript', arguments: { code } });
const native = operation => vm.runInNewContext(`(function(){${operation.code}\n})()`, { JSON });

test('a returned partial edit preserves its ledger and stops subsequent steps by default', async () => {
  const failure = js('return {status:"failed",partial:true,completed:[61],error:"setter ignored"};');
  for (const stopOnError of [true, false]) {
    const op = await buildOperation('coreldraw_batch', { steps: [failure, js('return 2;')], stopOnError });
    const response = native(op);
    assert.equal(response.steps.length, stopOnError ? 1 : 2);
    const result = await op.finish(response);
    assert.equal(result.partial, true);
    assert.equal(result.completed, stopOnError ? 0 : 1);
    assert.equal(result.steps[0].ok, false);
    assert.equal(result.steps[0].result.completed[0], 61);
    assert.equal(result.steps[0].error, 'setter ignored');
    assert.equal(result.steps[1].ok, !stopOnError);
  }
});

test('batch bounds the full UTF-8 response and halts edits when evidence no longer fits', async () => {
  const large = js('return "界".repeat(30000);');
  const op = await buildOperation('coreldraw_batch', {
    steps: [large, large, large, js('return 4;')], stopOnError: false,
  });
  const response = native(op);
  assert.ok(Buffer.byteLength(JSON.stringify({ok:true, result:response})) <= 262144);
  const result = await op.finish(response);
  assert.equal(result.completed, 2);
  assert.equal(result.steps[2].truncated, true);
  assert.equal(result.steps[2].executed, true);
  assert.equal(result.steps[3].skipped, true);
  assert.equal(result.partial, true);
});

test('an unserializable batch result preserves previous evidence and stops execution', async () => {
  const op = await buildOperation('coreldraw_batch', {
    steps: [js('return 1;'), js('var obj={};obj.self=obj;return obj;'), js('return 3;')],
  });
  const result = await op.finish(native(op));
  assert.equal(result.steps[0].result, 1);
  assert.equal(result.steps[1].ok, false);
  assert.equal(result.steps[2].skipped, true);
});

test('batch activity redacts raw JavaScript before applying the argument length bound', () => {
  for (const suffix of ['', 'x'.repeat(4000)]) {
    const code = 'return "private-source-' + suffix + '";';
    const entry = activityEntry({tool:'coreldraw_batch', args:{steps:[js(code)]}, startedAt:Date.now()});
    assert.equal(JSON.stringify(entry).includes('private-source'), false);
    assert.equal(entry.arguments.steps[0].arguments.codeLength, code.length);
    assert.match(entry.arguments.steps[0].arguments.codeSha256, /^[a-f0-9]{64}$/);
  }
});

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
