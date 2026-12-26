import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { advancedArtworkTools, buildAdvancedArtworkOperation } from '../src/advanced-artwork.mjs';
import { documentScript } from '../src/document.mjs';
import { validateSchema } from '../src/tools.mjs';

const collection = values => ({ get Count() { return values.length; }, Item(i) { return values[i - 1]; } });

function fixture() {
  const layers = [], events = [];
  let nextId = 1;
  let workingLayer;

  function makeLayer(name) {
    const shapes = [];
    const layer = { Name: name, Visible: true, Editable: true, Printable: true, shapes, Shapes: collection(shapes),
      CreateCurve(curve) { return makeShape(layer, 3, curve.box, curve.paths); },
      Delete() { layers.splice(layers.indexOf(layer), 1); },
    };
    layers.push(layer);
    return layer;
  }

  function insideBox(outer, inner) {
    return outer[0] < inner[0] && outer[1] < inner[1] && outer[2] > inner[2] && outer[3] > inner[3];
  }

  function makePath(box, isClosed = true) {
    const [left, bottom, right, top] = box;
    return { Closed: isClosed, Segments: { Count: 4 },
      Nodes: collection([{ PositionX: left, PositionY: bottom }]),
      IsPointInside(x, y) { return x > left && y > bottom && x < right && y < top; },
      GetCopy() { return { box, paths: [makePath(box, isClosed)] }; },
    };
  }

  function makeShape(layer, type, box, paths = [makePath(box)]) {
    const [left, bottom, right, top] = box;
    const shape = {
      StaticID: nextId++, Type: type, Name: '', Layer: layer, Effects: { Count: 0 },
      LeftX: left, BottomY: bottom, RightX: right, TopY: top, SizeWidth: right - left, SizeHeight: top - bottom,
      Fill: { Type: 1, UniformColor: { HexValue: '000000' },
        ApplyUniformFill(color) { this.Type = 1; this.UniformColor = color; }, ApplyNoFill() { this.Type = 0; } },
      Outline: { Type: 0, Width: 0, Color: { HexValue: '000000', CopyAssign(color) { this.HexValue = color.HexValue; } },
        set Style(value) { if (value === 'solid') this.Type = 1; },
        SetNoOutline() { this.Type = 0; this.Width = 0; } },
      Curve: { box, paths, SubPaths: collection(paths), Area: (right - left) * (top - bottom),
        IntersectsWith(other) {
          const b = other.box;
          return left <= b[2] && right >= b[0] && bottom <= b[3] && top >= b[1] &&
            !insideBox(box, b) && !insideBox(b, box);
        } },
      CopyToLayer(destination) { return makeShape(destination, shape.Type, box, paths); },
      ConvertToCurves() { shape.Type = 3; },
      CreateContour(direction, offset) {
        events.push(['contour', direction, offset]);
        return { Separate: () => collection([shape, makeShape(layer, 3,
          [left - offset, bottom - offset, right + offset, top + offset])]) };
      },
      Delete() { layer.shapes.splice(layer.shapes.indexOf(shape), 1); },
    };
    if (type === 5) shape.Bitmap = { Trace(...settings) {
      events.push(['trace', ...settings]);
      return { Finish: () => collection([makeShape(layer, 3, box)]) };
    } };
    layer.shapes.push(shape);
    return shape;
  }

  const sourceLayer = makeLayer('Artwork');
  const page = {
    Layers: collection(layers),
    get Shapes() { return collection(layers.flatMap(layer => layer.shapes)); },
    CreateLayer(name) {
      const layer = makeLayer(name);
      if (name.startsWith('__MCP cut ')) workingLayer = layer;
      return layer;
    },
  };
  const doc = { Name: 'Test', FullFileName: '', Unit: 3, ActiveLayer: sourceLayer, ActivePage: page,
    Activate() {}, BeginCommandGroup() { events.push('begin'); }, EndCommandGroup() { events.push('end'); } };
  const flags = { hole: true, disconnected: false, boundaryOffset: 0 };
  const host = {
    Documents: collection([doc]), ActiveDocument: doc,
    ConvertUnits(value) { return value; }, OutlineStyles: { Item() { return 'solid'; } },
    CreateRGBColor(...channels) { return { HexValue: channels.map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase() }; },
    CreateShapeRange() {
      const shapes = [];
      return { get Count() { return shapes.length; }, Item(i) { return shapes[i - 1]; },
        Add(shape) { shapes.push(shape); },
        CreateBoundary(x, y, top, deleteSources) {
          const left = Math.min(...shapes.map(shape => shape.LeftX));
          const bottom = Math.min(...shapes.map(shape => shape.BottomY));
          const right = Math.max(...shapes.map(shape => shape.RightX));
          const upper = Math.max(...shapes.map(shape => shape.TopY));
          assert.ok(x < left && y < bottom && top === true && deleteSources === false);
          events.push('boundary');
          const box = [left + flags.boundaryOffset, bottom, right, upper];
          const paths = [makePath(box)];
          if (flags.hole) paths.push(makePath([left + 3, bottom + 3, left + 4, bottom + 4]));
          if (flags.disconnected) paths.push(makePath([right + 2, bottom, right + 3, upper]));
          return makeShape(workingLayer, 3, box, paths);
        },
      };
    },
  };
  return { host, makeShape, sourceLayer, layers, events, flags };
}

function run(name, args, ctx) {
  const definition = advancedArtworkTools.find(tool => tool.name === 'coreldraw_' + name);
  validateSchema(definition.inputSchema, args);
  const operation = buildAdvancedArtworkOperation(definition.name);
  const code = documentScript(args, operation.body, operation);
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${code}})()`, { host: ctx.host })));
}

function editableNode(x, y, ending = true) {
  return { PositionX: x, PositionY: y, IsEnding: ending,
    SetPosition(nx, ny) { this.PositionX = nx; this.PositionY = ny; } };
}

test('PowerTRACE passes the native logo settings, preserves the bitmap and returns new curves', () => {
  const ctx = fixture();
  const source = ctx.makeShape(ctx.sourceLayer, 5, [0, 0, 10, 10]);
  const result = run('trace_bitmap', { id: source.StaticID, detail: 91, removeBackground: false }, ctx);
  assert.deepEqual(ctx.events[1], ['trace', 2, -1, 91, 99, 0, 0, false, false, false]);
  assert.equal(result.sourceId, source.StaticID);
  assert.deepEqual(result.curveIds, [result.shapeIds[0]]);
  assert.ok(ctx.sourceLayer.shapes.includes(source));
  const nativeCurve = ctx.sourceLayer.shapes[1];
  assert.throws(() => run('trace_bitmap', { id: nativeCurve.StaticID }, ctx), /requires one native bitmap/);
});

test('node edits reject duplicate and out-of-range indices before changing any position', () => {
  const ctx = fixture();
  const source = ctx.makeShape(ctx.sourceLayer, 3, [0, 0, 10, 10]);
  const first = editableNode(0, 0);
  source.Curve.Nodes = collection([first, editableNode(10, 10)]);
  for (const index of [1, 3]) {
    assert.throws(() => run('edit_curve_nodes', { id: source.StaticID, nodes: [{ index: 1, x: 10, y: 20 }, { index, x: 20, y: 30 }] }, ctx), /duplicate|out of range/i);
    assert.equal(first.PositionX, 0);
  }
  assert.deepEqual(run('edit_curve_nodes', { id: source.StaticID, nodes: [{ index: 1, x: 6, y: 7 }] }, ctx).nodes,
    [{ index: 1, x: 6, y: 7 }]);
});

test('node moves detect silently ignored writes and restore previously moved nodes', () => {
  const ctx = fixture();
  const source = ctx.makeShape(ctx.sourceLayer, 3, [0, 0, 10, 10]);
  const first = editableNode(0, 0), ignored = editableNode(10, 10);
  ignored.SetPosition = () => {};
  source.Curve.Nodes = collection([first, ignored]);
  assert.throws(() => run('edit_curve_nodes', { id: source.StaticID, nodes: [{ index: 1, x: 1, y: 2 }, { index: 2, x: 3, y: 4 }] }, ctx), /readback/i);
  assert.deepEqual([first.PositionX, first.PositionY], [0, 0]);
});

test('join requires open endpoints and a confirmed native merge', () => {
  const ctx = fixture();
  const source = ctx.makeShape(ctx.sourceLayer, 3, [0, 0, 10, 10]);
  const nodes = [editableNode(0, 0), editableNode(3, 3, false), editableNode(10, 10)];
  source.Curve.Nodes = collection(nodes);
  nodes[0].JoinWith = () => {};
  assert.throws(() => run('join_curve_nodes', { id: source.StaticID, first: 1, second: 2 }, ctx), /ending nodes/i);
  assert.throws(() => run('join_curve_nodes', { id: source.StaticID, first: 1, second: 3 }, ctx), /did not confirm/i);
  nodes[0].JoinWith = node => nodes.splice(nodes.indexOf(node), 1);
  assert.deepEqual(run('join_curve_nodes', { id: source.StaticID, first: 1, second: 3 }, ctx),
    { shapeId: source.StaticID, before: 3, after: 2, joined: true });
});

test('simplification reports observed counts, including a native no-op', () => {
  const ctx = fixture();
  const source = ctx.makeShape(ctx.sourceLayer, 3, [0, 0, 10, 10]);
  const nodes = [editableNode(0, 0), editableNode(3, 3), editableNode(10, 10)];
  source.Curve.Nodes = collection(nodes);
  source.Curve.AutoReduceNodes = (amount, onlySelected) => {
    assert.equal(onlySelected, false);
    if (amount >= 25) nodes.splice(1, 1);
  };
  assert.equal(run('simplify_curve', { id: source.StaticID, amount: 1 }, ctx).changed, false);
  assert.deepEqual(run('simplify_curve', { id: source.StaticID, amount: 25 }, ctx),
    { shapeId: source.StaticID, before: 3, after: 2, changed: true });
});

test('exterior cut drops interior loops both before and after the native offset', () => {
  const ctx = fixture();
  const source = ctx.makeShape(ctx.sourceLayer, 1, [0, 0, 20, 20]);
  const result = run('create_exterior_cut', { ids: [source.StaticID] }, ctx);
  assert.deepEqual(result.bounds, [-2, -2, 22, 22]);
  assert.equal(result.closed, true);
  assert.equal(result.subpathCount, 1);
  assert.equal(result.object.fill.type, 0);
  assert.equal(result.object.outline.color, 'FF00FF');
  assert.equal(result.layerPrintable, false);
  assert.equal(ctx.events.filter(event => event === 'boundary').length, 2);
  assert.deepEqual(ctx.layers.map(layer => layer.Name), ['Artwork', 'Sticker Kiss Cut']);
  assert.deepEqual(ctx.sourceLayer.shapes, [source]);
  assert.equal(source.Type, 1);
});

test('exterior cut rejects disconnected or undersized boundaries and cleans the scratch layer', () => {
  for (const scenario of ['disconnected', 'undersized']) {
    const ctx = fixture();
    const source = ctx.makeShape(ctx.sourceLayer, 3, [0, 0, 20, 20]);
    if (scenario === 'disconnected') ctx.flags.disconnected = true;
    else ctx.flags.boundaryOffset = 10;
    assert.throws(() => run('create_exterior_cut', { ids: [source.StaticID], offset: scenario === 'disconnected' ? 0 : 2 }, ctx),
      /exactly one exterior|did not enclose/i);
    assert.deepEqual(ctx.layers, [ctx.sourceLayer]);
    assert.deepEqual(ctx.sourceLayer.shapes, [source]);
  }
});

test('exterior cut rejects duplicate cuts without editing the existing path', () => {
  const ctx = fixture();
  const source = ctx.makeShape(ctx.sourceLayer, 3, [0, 0, 20, 20]);
  run('create_exterior_cut', { ids: [source.StaticID], offset: 0 }, ctx);
  const originalCut = ctx.layers[1].shapes[0];
  assert.throws(() => run('create_exterior_cut', { ids: [source.StaticID], offset: 0 }, ctx), /existing path overlaps/i);
  assert.deepEqual(ctx.layers[1].shapes, [originalCut]);
  assert.equal(ctx.layers.length, 2);
});

test('exterior cleanup never deletes an existing object returned instead of a new cut', () => {
  const ctx = fixture();
  const source = ctx.makeShape(ctx.sourceLayer, 3, [0, 0, 20, 20]);
  const layer = ctx.host.ActiveDocument.ActivePage.CreateLayer('Sticker Kiss Cut');
  const oldCut = ctx.makeShape(layer, 3, [100, 100, 120, 120]);
  layer.CreateCurve = () => oldCut;
  assert.throws(() => run('create_exterior_cut', { ids: [source.StaticID], offset: 0 }, ctx), /did not create a new curve/i);
  assert.deepEqual(layer.shapes, [oldCut]);
  assert.deepEqual(ctx.layers, [ctx.sourceLayer, layer]);
});
