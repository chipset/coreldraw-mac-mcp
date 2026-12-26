import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { advancedStyleTools, buildAdvancedStyleOperation } from '../src/advanced-style.mjs';
import { documentScript } from '../src/document.mjs';
import { validateSchema } from '../src/tools.mjs';

function collection(items) {
  return { get Count() { return items.length; }, Item(index) { return items[index - 1]; } };
}

function shape(id) {
  return { StaticID: id, Type: 1, LeftX: 10, BottomY: 20, SizeWidth: 4, SizeHeight: 6 };
}

function rgb(hex) {
  return { HexValue: hex.replace(/^#/, '').toLowerCase() };
}

function fixture(shapes) {
  const ledger = [], selection = [];
  const doc = {
    Name: 'test', FullFileName: '', ActivePage: { Shapes: collection(shapes) }, ActiveLayer: {},
    Activate() { host.ActiveDocument = this; },
    Selection() { return { Shapes: collection(selection) }; },
    BeginCommandGroup(label) { ledger.push(['begin', label]); },
    EndCommandGroup() { ledger.push(['end']); },
  };
  const host = {
    Documents: collection([doc]), ActiveDocument: doc,
    CreateRGBColor(...components) { return rgb(components.map(value => value.toString(16).padStart(2, '0')).join('')); },
  };
  return { host, ledger, selection };
}

function execute(suffix, args, state) {
  const name = `coreldraw_${suffix}`;
  const tool = advancedStyleTools.find(tool => tool.name === name);
  validateSchema(tool.inputSchema, args);
  const operation = buildAdvancedStyleOperation(name, args);
  const code = documentScript({ document: 'name:test', ...args }, operation.body, operation);
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${code}\n})()`, { host: state.host })));
}

const stops = [
  { position: 0, color: '#112233' }, { position: 25, color: '#445566' },
  { position: 70, color: '#aabbcc' }, { position: 100, color: '#ddeeff' },
];

test('fountain fill reads back actual stops, non-linear type and normalized angle', () => {
  const object = shape(1), nativeCalls = [];
  object.Fill = { ApplyFountainFill(start, end, kind, angle) {
    const points = [{ Position: 0, Color: start }, { Position: 100, Color: end }];
    this.Fountain = { Type: kind, Angle: 360 + angle, StartColor: start, EndColor: end,
      Colors: { get Count() { return points.length; }, Item(index) { return points[index]; },
        Add(color, position) { points.splice(points.length - 1, 0, { Position: position, Color: color }); } },
    };
    nativeCalls.push([kind, angle]);
  } };
  const state = fixture([object]);
  for (const [type, angle, expectedType] of [['linear', -30, 1], ['radial', 0, 2], ['conical', 15, 3], ['square', 80, 4]]) {
    const result = execute('set_fountain_fill', { id: 1, type, angle, stops }, state);
    assert.equal(result.type, type);
    assert.equal(result.angle, type === 'radial' ? null : 360 + angle);
    assert.deepEqual(result.stops, stops.map(stop => ({ ...stop, color: stop.color.toUpperCase() })));
    assert.deepEqual(nativeCalls.at(-1), [expectedType, angle]);
  }
});

test('invalid fountain definitions fail before native edits, and ignored native stop writes fail readback', () => {
  const object = shape(1), state = fixture([object]);
  assert.throws(() => execute('set_fountain_fill', { id: 1, type: 'linear', stops: [stops[0], stops[1], stops[1], stops[3]] }, state), /increase/);
  assert.throws(() => execute('set_fountain_fill', { id: 1, type: 'radial', angle: 45, stops }, state), /radial/i);
  assert.throws(() => execute('set_fountain_fill', { id: 1, type: 'linear', stops: stops.slice(0, 3) }, state), /increase/);
  assert.throws(() => execute('set_fountain_fill', { id: 1, type: 'linear', stops: [] }, state), /count/);
  assert.deepEqual(state.ledger, []);
  object.Fill = { ApplyFountainFill(start, end, kind, angle) {
    this.Fountain = { Type: kind, Angle: angle, StartColor: start, EndColor: end,
      Colors: { Count: 0, Add() {} } };
  } };
  assert.throws(() => execute('set_fountain_fill', { id: 1, type: 'square', stops }, state), /verified.*Undo/);
  assert.deepEqual(state.ledger.map(([event]) => event), ['begin', 'end']);
});

test('drop shadow requires a new native effect and verifies its parameters', () => {
  const object = shape(1), effects = [];
  object.Effects = collection(effects);
  object.CreateDropShadow = (type, opacity, feather, x, y, color) => {
    const effect = { DropShadow: { Type: type, Opacity: opacity, Feather: feather, OffsetX: x, OffsetY: y, Color: color } };
    effects.push(effect);
    return effect;
  };
  const state = fixture([object]);
  assert.deepEqual(execute('create_drop_shadow', { id: 1, offsetX: 1, offsetY: -2 }, state), {
    shapeId: 1, offsetX: 1, offsetY: -2, opacity: 50, feather: 15, color: '#000000',
  });
  object.CreateDropShadow = () => effects[0];
  assert.throws(() => execute('create_drop_shadow', { id: 1, offsetX: 1, offsetY: -2 }, state), /creation could not be verified/);
  object.CreateDropShadow = () => {
    const result = { DropShadow: { Type: 0, Opacity: 25, Feather: 15, OffsetX: 1, OffsetY: -2, Color: rgb('#000000') } };
    effects.push(result);
    return result;
  };
  assert.throws(() => execute('create_drop_shadow', { id: 1, offsetX: 1, offsetY: -2 }, state), /settings could not be verified/);
});

function clipFixture() {
  const frame = shape(10), first = shape(11), second = shape(12), old = shape(13);
  const page = [frame, first, second], contents = [old], modes = [];
  const state = fixture(page);
  frame.CreateSelection = () => state.selection.splice(0, state.selection.length, frame);
  frame.PowerClip = { Shapes: collection(contents), ExtractShapes() {
    assert.deepEqual(state.selection, [frame]);
    const result = contents.splice(0);
    page.push(...result);
    return collection(result);
  } };
  for (const shape of [first, second]) {
    shape.AddToPowerClip = (target, center) => {
      assert.equal(target, frame);
      modes.push(center);
      page.splice(page.indexOf(shape), 1);
      contents.push(shape);
    };
  }
  return { state, page, frame, first, second, modes };
}

test('PowerClip updates exact page and frame membership and paginates direct inspection', () => {
  const { state, modes, page } = clipFixture();
  assert.deepEqual(execute('add_to_powerclip', { frameId: 10, ids: [11] }, state), { frameId: 10, movedIds: [11], contentsCount: 2 });
  execute('add_to_powerclip', { frameId: 10, ids: [12], center: true }, state);
  assert.deepEqual(modes, [0, -1]);
  const preview = execute('inspect_powerclip', { frameId: 10, offset: 1, limit: 1 }, state);
  assert.equal(preview.total, 3);
  assert.deepEqual(preview.contents, [{ shapeId: 11, type: 1, bounds: { x: 10, y: 20, width: 4, height: 6 } }]);
  assert.equal(preview.nextOffset, 2);
  assert.deepEqual(execute('extract_powerclip', { frameId: 10 }, state), { frameId: 10, extractedIds: [13, 11, 12] });
  assert.deepEqual(page.map(s => s.StaticID), [10, 13, 11, 12]);
  assert.equal(execute('inspect_powerclip', { frameId: 10 }, state).total, 0);
  assert.equal(execute('inspect_powerclip', { frameId: 11 }, state).hasPowerClip, false);
});

test('PowerClip rejects wrong IDs before placing any source and catches ignored native changes', () => {
  const { state, frame, first, modes } = clipFixture();
  assert.throws(() => execute('add_to_powerclip', { frameId: 10, ids: [11, 10] }, state), /own frame/);
  assert.throws(() => execute('add_to_powerclip', { frameId: 10, ids: [11, 99] }, state), /top-level/);
  assert.deepEqual(modes, []);
  first.AddToPowerClip = () => {};
  assert.throws(() => execute('add_to_powerclip', { frameId: 10, ids: [11] }, state), /membership.*verified/i);
  frame.PowerClip.ExtractShapes = () => frame.PowerClip.Shapes;
  assert.throws(() => execute('extract_powerclip', { frameId: 10 }, state), /Remaining PowerClip membership/);
});

test('default PowerClip placement verifies that native clipping kept source bounds', () => {
  const { state, first } = clipFixture();
  const add = first.AddToPowerClip;
  first.AddToPowerClip = (...args) => { add(...args); first.LeftX += 1; };
  assert.throws(() => execute('add_to_powerclip', { frameId: 10, ids: [11] }, state), /source bounds.*11/);
});
