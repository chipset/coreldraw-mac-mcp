import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { buildGangSheetOperation, gangSheetTools } from '../src/gang-sheet.mjs';
import { documentScript } from '../src/document.mjs';
import { validateSchema } from '../src/tools.mjs';

const collection = values => ({ get Count() { return values.length; }, Item: index => values[index - 1] });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} ≠ ${expected}`);

function fixture(unit = 3) {
  const mm = unit === 1 ? 25.4 : 1;
  const pages = [], events = [];
  let nextId = 1;
  const doc = { Name: 'patches', FullFileName: '', Unit: unit, Pages: collection(pages),
    Activate() { host.ActiveDocument = this; },
    BeginCommandGroup(label) { events.push(label); },
    EndCommandGroup() { events.push('end'); },
    AddPages(n) { events.push('append'); for (let i = 0; i < n; i++) makePage(); },
  };
  const host = { ActiveDocument: doc, Documents: collection([doc]) };

  function makePage() {
    const layers = [], index = pages.length + 1;
    const page = { Index: index, Name: 'Page ' + index, Layers: collection(layers),
      LeftX: index === 1 ? 0 : 200 / mm, BottomY: index === 1 ? 0 : 100 / mm,
      SizeWidth: 200 / mm, SizeHeight: 200 / mm,
      get Shapes() { return collection(layers.flatMap(layer => layer.objects)); },
      SetSize(width, height) { this.SizeWidth = width; this.SizeHeight = height; },
      Activate() { doc.ActivePage = this; doc.ActiveLayer = layers[0]; },
      CreateLayer(Name) {
        const layer = { Name, Page: page, Master: false, Printable: true, Editable: true, Visible: true, objects: [],
          get Shapes() { return collection(this.objects); } };
        layers.unshift(layer);
        return layer;
      },
      Delete() { events.push('delete'); assert.equal(pages.at(-1), this); pages.pop(); },
    };
    pages.push(page);
    page.CreateLayer('Layer 1');
    return page;
  }

  function makeShape(layer, values, type = 1, stroke = 0, children = []) {
    const [LeftX, BottomY, SizeWidth, SizeHeight] = values.map(v => v / mm);
    const shape = { StaticID: nextId++, Layer: layer, LeftX, BottomY, SizeWidth, SizeHeight, Type: type, Shapes: collection(children),
      GetBoundingBox(UseOutline) {
        const edge = UseOutline ? stroke / mm : 0;
        return { x: this.LeftX - edge, y: this.BottomY - edge, Width: this.SizeWidth + 2 * edge, Height: this.SizeHeight + 2 * edge };
      },
      CopyToLayer(destination) {
        const copy = makeShape(destination, box(this), type, stroke, children);
        events.push(['copy', this.StaticID, copy.StaticID]);
        return copy;
      },
      Move(dx, dy) { this.LeftX += dx; this.BottomY += dy; },
    };
    layer.objects.unshift(shape);
    return shape;
  }
  const box = shape => [shape.LeftX, shape.BottomY, shape.SizeWidth, shape.SizeHeight].map(v => v * mm);
  const source = makePage(), artwork = source.Layers.Item(1), cutting = source.CreateLayer('Sticker Kiss Cut');
  cutting.Printable = false;
  cutting.Editable = false;
  cutting.Visible = false;
  const large = makeShape(artwork, [10, 20, 40, 20]);
  const outline = makeShape(cutting, [9, 19, 42, 22], 3, 0.2);
  const child = makeShape(artwork, [71, 81, 7, 5]);
  artwork.objects.shift();
  const small = makeShape(artwork, [70, 80, 25, 15], 7, 0, [child]);
  source.Activate();
  const args = { document: 'name:patches', sheetWidthMm: 104, sheetHeightMm: 75,
    marginMm: 5, gapMm: 4, pageName: 'Mixed patches',
    items: [{ ids: [large.StaticID, outline.StaticID], quantity: 2 }, { ids: [small.StaticID], quantity: 3 }] };
  return { host, doc, source, pages, events, args, large, outline, small, child, cutting, box };
}

function run(state, changes = {}) {
  const args = { ...state.args, ...changes };
  const definition = gangSheetTools[0];
  validateSchema(definition.inputSchema, args);
  const operation = buildGangSheetOperation(definition.name);
  return JSON.parse(JSON.stringify(runInNewContext(`(function(){${documentScript(args, operation.body, operation)}\n})()`, { host: state.host })));
}

test('mixed patches fit at true size with editable copies and original print/cut alignment', () => {
  const state = fixture(1), before = [state.large, state.outline, state.small].map(state.box);
  const result = run(state), target = state.pages[1];
  assert.equal(result.sourcePageIndex, 1);
  assert.equal(result.pageIndex, 2);
  assert.equal(target.Name, 'Mixed patches');
  assert.equal(state.doc.Unit, 1);
  assert.equal(state.doc.ActivePage, target);
  near(target.SizeWidth, 104 / 25.4);
  near(target.SizeHeight, 75 / 25.4);
  assert.equal(result.patchCount, 5);
  assert.equal(result.objectCount, 7);
  assert.equal(result.boundsMode, 'outline');
  assert.deepEqual(result.copies.map(copy => [copy.itemIndex, copy.copyIndex]), [[1, 1], [1, 2], [2, 1], [2, 2], [2, 3]]);
  assert.equal(new Set(result.copies.flatMap(copy => copy.copiedIds)).size, 7);
  assert.deepEqual([state.large, state.outline, state.small].map(state.box), before);
  assert.equal(state.source.Shapes.Count, 3);
  assert.equal(target.Shapes.Count, 7);

  const byId = new Map(Array.from({ length: target.Shapes.Count }, (_, i) => {
    const shape = target.Shapes.Item(i + 1);
    return [shape.StaticID, shape];
  }));
  for (const copy of result.copies) {
    assert.ok(copy.xMm >= 5 - 1e-8 && copy.yMm >= 5 - 1e-8);
    assert.ok(copy.xMm + copy.widthMm <= 99 + 1e-8 && copy.yMm + copy.heightMm <= 70 + 1e-8);
    for (const other of result.copies.filter(other => other !== copy)) {
      const gapX = Math.max(other.xMm - copy.xMm - copy.widthMm, copy.xMm - other.xMm - other.widthMm);
      const gapY = Math.max(other.yMm - copy.yMm - copy.heightMm, copy.yMm - other.yMm - other.heightMm);
      assert.ok(Math.max(gapX, gapY) >= 4 - 1e-8);
    }
    if (copy.itemIndex === 1) {
      near(copy.widthMm, 42.4);
      near(copy.heightMm, 22.4);
      const outer = copy.copiedIds.map(id => byId.get(id)).find(shape => shape.Type === 3);
      const inner = copy.copiedIds.map(id => byId.get(id)).find(shape => shape.Type === 1);
      const [x, y, w, h] = state.box(inner), [cx, cy, cw, ch] = state.box(outer);
      near(x - cx, 1);
      near(y - cy, 1);
      near(w, 40);
      near(h, 20);
      near(cw, 42);
      near(ch, 22);
      assert.equal(outer.Layer.Name, 'Sticker Kiss Cut');
      assert.equal(outer.Layer.Printable, false);
      assert.equal(outer.Layer.Visible, false);
      assert.equal(outer.Layer.Editable, false);
      assert.equal(inner.Layer.Name, 'Layer 1 (Gang 1)');
      assert.equal(inner.Layer.Printable, true);
    } else {
      const group = byId.get(copy.copiedIds[0]);
      assert.equal(group.Type, 7);
      assert.equal(group.Shapes.Count, 1);
    }
  }
});

test('reports the fallback when accurate outline bounds are unavailable', () => {
  const state = fixture();
  state.outline.GetBoundingBox = () => { throw new Error('Native format unavailable'); };
  const result = run(state);
  assert.equal(result.boundsMode, 'mixed');
  assert.equal(result.copies[0].widthMm, 42);
});

test('refuses insufficient space, child IDs, copy limits and duplicate IDs before appending a page', () => {
  for (const [changes, error] of [
    [state => ({ sheetHeightMm: 30 }), /fit/],
    [state => ({ sheetWidthMm: 30 }), /wider/],
    [state => ({ items: [{ ids: [state.child.StaticID], quantity: 1 }] }), /Top-level/],
    [state => ({ items: [{ ids: [state.large.StaticID], quantity: 250 }, { ids: [state.small.StaticID], quantity: 1 }] }), /exceeds 250 patches/],
    [state => ({ items: [{ ids: [state.large.StaticID, state.large.StaticID], quantity: 1 }] }), /duplicate/],
  ]) {
    const state = fixture();
    assert.throws(() => run(state, changes(state)), error);
    assert.equal(state.pages.length, 1);
    assert.ok(!state.events.includes('append'));
  }
});

test('refuses printable master artwork before editing', () => {
  const state = fixture();
  state.doc.MasterPage = { Layers: collection([{ Printable: true, Shapes: collection([{}]) }]) };
  assert.throws(() => run(state), /master-page artwork/);
  assert.equal(state.pages.length, 1);
  assert.ok(!state.events.includes('append'));
});

test('counts group descendants towards the copy budget before adding a page', () => {
  const state = fixture();
  state.small.Shapes = collection(Array.from({ length: 41 }, () => state.child));
  assert.throws(() => run(state, { items: [{ ids: [state.small.StaticID], quantity: 250 }] }), /10000 copied objects/);
  assert.equal(state.pages.length, 1);
  assert.ok(!state.events.includes('append'));
});

test('cleans a partial gang sheet and preserves source artwork when native copying fails', () => {
  const state = fixture(), before = [state.large, state.outline, state.small].map(state.box);
  state.large.CopyToLayer = () => state.large;
  assert.throws(() => run(state), /Separate destination artwork copy/);
  assert.deepEqual([state.large, state.outline, state.small].map(state.box), before);
  assert.equal(state.pages.length, 1);
  assert.ok(state.events.includes('delete'));
  assert.equal(state.doc.ActivePage, state.source);
});

function emulatePageRelativeOrigin(shape, state) {
  for (const key of ['LeftX', 'BottomY']) {
    let nativeValue = shape[key];
    const origin = () => state.doc.ActivePage[key] - state.source[key];
    Object.defineProperty(shape, key, {
      get() { return nativeValue - origin(); },
      set(value) { nativeValue = value + origin(); },
    });
  }
}

test('verifies source bounds on the original page when Corel coordinates rebase', () => {
  const state = fixture(1);
  const originals = [state.large, state.outline, state.small];
  for (const shape of originals) emulatePageRelativeOrigin(shape, state);
  const before = originals.map(state.box);
  const result = run(state);
  assert.equal(state.doc.ActivePage.Index, result.pageIndex);
  assert.notDeepEqual(originals.map(state.box), before);
  state.source.Activate();
  assert.deepEqual(originals.map(state.box), before);
});

test('rejects a real change to page-relative source geometry and removes the appended page', () => {
  const state = fixture();
  emulatePageRelativeOrigin(state.large, state);
  const copy = state.large.CopyToLayer;
  state.large.CopyToLayer = function (destination) {
    const created = copy.call(this, destination);
    this.LeftX += 1;
    return created;
  };
  assert.throws(() => run(state), /A source object changed bounds during copy/);
  assert.equal(state.pages.length, 1);
  assert.equal(state.doc.ActivePage, state.source);
});
