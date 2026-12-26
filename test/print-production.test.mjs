import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { printProductionTools, buildPrintProductionOperation } from '../src/print-production.mjs';
import { validateSchema } from '../src/tools.mjs';

const swatch = { Type: 10, IsSpot: true, SpotColorName: 'CutContour', PaletteIdentifier: 'Print Shop', Tint: 65 };

function fixture() {
  const ink = { SpotAssignByName(identifier, name, tint) { Object.assign(this, swatch, { PaletteIdentifier: identifier, SpotColorName: name, Tint: tint }); } };
  const shape = {
    StaticID: 1,
    Fill: { Type: 1, ApplyUniformFill(color) { this.UniformColor = { ...color }; } },
    // CorelDRAW 2021 Mac silently ignored the spot color passed to SetProperties.
    Outline: { Type: 1, Width: 0.1693, Color: { Type: 2, IsSpot: false }, SetProperties() {} },
  };
  const host = {
    CreateRGBColor: () => ink,
    Palettes: { Count: 1, Item: () => ({ Name: 'Print shop palette', Identifier: 'Print Shop', ColorCount: 4 }) },
  };
  return { ink, shape, host, getShape(id) { if (id === 1) return shape; throw new Error('Shape not found'); } };
}

function run(name, args, context) {
  const tool = printProductionTools.find(item => item.name === name);
  assert.ok(tool);
  validateSchema(tool.inputSchema, args);
  const operation = buildPrintProductionOperation(name);
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${operation.body}})()`, { ...context, args })));
}

test('named spot palette inventory and outline readback establish an exact existing ink', () => {
  const context = fixture();
  assert.deepEqual(run('coreldraw_list_spot_palettes', {}, context), {
    palettes: [{ name: 'Print shop palette', paletteIdentifier: 'Print Shop', colorCount: 4 }], total: 1, truncated: false,
  });
  const args = { ids: [1], target: 'outline', paletteIdentifier: 'Print Shop', spotName: 'CutContour', tint: 65 };
  const applied = run('coreldraw_apply_spot_color', args, context);
  assert.equal(buildPrintProductionOperation('coreldraw_apply_spot_color').mutates, true);
  assert.equal(applied.spotVerified, true);
  assert.equal(context.shape.Outline.Width, 0.1693);
  assert.equal(context.shape.Outline.Type, 1);
  assert.equal(context.shape.Fill.UniformColor, undefined);
  const inspected = run('coreldraw_inspect_print_colors', { ids: [1] }, context).objects[0];
  assert.deepEqual(inspected.outline, { status: 'available', isSpot: true, model: 10, name: 'CutContour', paletteIdentifier: 'Print Shop', tint: 65 });
});

test('spot fill refuses silent native no-op, missing target and non-spot palette fallback', () => {
  const args = { ids: [1], target: 'fill', paletteIdentifier: 'Print Shop', spotName: 'CutContour' };
  const context = fixture();
  let calls = 0;
  context.shape.Fill.ApplyUniformFill = () => { calls++; };
  assert.throws(() => run('coreldraw_apply_spot_color', { ...args, ids: [1, 2] }, context), /not found/);
  assert.equal(calls, 0);
  assert.throws(() => run('coreldraw_apply_spot_color', args, context), /differs after applying/);
  assert.equal(calls, 1);
  context.ink.SpotAssignByName = () => { context.ink.IsSpot = false; };
  assert.throws(() => run('coreldraw_apply_spot_color', args, context), /could not be verified/);
  assert.equal(calls, 1);
});
