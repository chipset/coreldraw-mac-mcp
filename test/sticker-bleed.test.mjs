import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { buildBleedOperation } from '../src/sticker-bleed.mjs';
import { buildOperation } from '../src/tools.mjs';

// Shapes in millimeter documents, with only the members the bleed body uses.
let nextId = 100;
function shape({ x, y, w, h, type = 3, fill = null, z = 1 }) {
  return {
    StaticID: nextId++, Type: type, LeftX: x, BottomY: y, SizeWidth: w, SizeHeight: h, ZOrder: z, Name: '',
    Fill: fill ? { Type: 1, UniformColor: { HexValue: fill, GetCopy() { return { HexValue: fill }; } }, ApplyUniformFill(c) { this.UniformColor = c; } } : { Type: 0, ApplyUniformFill() {} },
    Outline: { SetNoOutline() {} },
    Move(dx, dy) { this.LeftX += dx; this.BottomY += dy; },
    SetSize(w2, h2) { this.SizeWidth = w2; this.SizeHeight = h2; },
    OrderBackOf(other) { this.behind = other.StaticID; },
    Delete() { this.deleted = true; },
  };
}

function corel(roots, { shortContour = false } = {}) {
  const made = [];
  const host = {
    ConvertUnits: (v, from, to) => { assert.deepEqual([from, to], [3, 3]); return v; },
    CreateShapeRange() {
      const items = [];
      return { Add: s => items.push(s), Group: () => ({ ...shape({ x: 0, y: 0, w: 1, h: 1 }), items }),
        CreateBoundary() {
          const xs = items.map(s => s.LeftX), ys = items.map(s => s.BottomY);
          const right = Math.max(...items.map(s => s.LeftX + s.SizeWidth)), top = Math.max(...items.map(s => s.BottomY + s.SizeHeight));
          const outline = shape({ x: Math.min(...xs), y: Math.min(...ys), w: right - Math.min(...xs), h: top - Math.min(...ys) });
          outline.CreateContour = (direction, offset) => {
            const grow = shortContour ? offset / 2 : offset;
            const ring = shape({ x: outline.LeftX - grow, y: outline.BottomY - grow, w: outline.SizeWidth + 2 * grow, h: outline.SizeHeight + 2 * grow });
            made.push(ring);
            return { Separate: () => ({ Count: 2, Item: i => [outline, ring][i - 1] }) };
          };
          made.push(outline);
          return outline;
        } };
    },
  };
  const byId = Object.fromEntries(roots.map(s => [s.StaticID, s]));
  return { host, doc: { Unit: 3 }, getShape: id => byId[id], made };
}

function run(args, context) {
  const operation = buildBleedOperation('coreldraw_add_bleed', args);
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${operation.body}\n})()`, {
    describeDocument: () => ({ id: 'name:Art' }), describeShape: s => ({ shapeId: s.StaticID }), color: hex => ({ HexValue: hex }),
    JSON, Math, ...context, args: operation.args,
  })));
}

test('vector bleed is an outline offset in the largest solid fill, behind the artwork', () => {
  const background = shape({ x: 10, y: 10, w: 50, h: 30, fill: '#1E88E5', z: 3 });
  const logo = shape({ x: 20, y: 15, w: 10, h: 10, fill: '#FFFFFF', z: 1 });
  const cut = shape({ x: 9, y: 9, w: 52, h: 32 });
  const context = corel([background, logo, cut]);
  const result = run({ document: 'name:Art', ids: [background.StaticID, logo.StaticID], cutId: cut.StaticID }, context);
  const [outline, ring] = context.made;
  assert.equal(outline.deleted, true);
  assert.equal(ring.behind, background.StaticID, 'placed behind the rearmost object');
  assert.equal(result.method, 'outline offset');
  assert.equal(result.color, '#1E88E5');
  assert.deepEqual(result.reachMm, { left: 2, bottom: 2, right: 2, top: 2 });
  assert.deepEqual([result.cut.leastMm, result.cut.boundsCovered, result.cut.covered], [1, true, null]);
  assert.match(result.warnings.join(' '), /bounding box/i);
  assert.equal(ring.Name, 'MCP bleed');
});

test('bitmap bleed is an enlarged copy, and short bleed or a cut outside it is reported', () => {
  const bitmap = shape({ x: 0, y: 0, w: 40, h: 20, type: 5 });
  bitmap.Duplicate = () => { const copy = shape({ x: 0, y: 0, w: 40, h: 20, type: 5 }); bitmap.copy = copy; return copy; };
  const wideCut = shape({ x: -3, y: -1, w: 46, h: 22 });
  const context = corel([bitmap, wideCut]);
  const result = run({ document: 'name:Art', ids: [bitmap.StaticID], bleedMm: 1.5, cutId: wideCut.StaticID }, context);
  assert.equal(result.method, 'enlarged bitmap copy');
  assert.deepEqual([bitmap.copy.LeftX, bitmap.copy.BottomY, bitmap.copy.SizeWidth, bitmap.copy.SizeHeight], [-1.5, -1.5, 43, 23]);
  assert.equal(result.cut.covered, false);
  assert.match(result.warnings[0], /does not reach past the cut line/);
  const art = shape({ x: 0, y: 0, w: 10, h: 10, fill: '#000000' });
  assert.throws(() => run({ document: 'name:Art', ids: [art.StaticID] }, corel([art], { shortContour: true })), /reaches only 1 mm/);
});

test('transparent padding can enclose the cut bounds without proving ink coverage', () => {
  const bitmap = shape({ x: 0, y: 0, w: 40, h: 20, type: 5 });
  bitmap.Duplicate = () => shape({ x: 0, y: 0, w: 40, h: 20, type: 5 });
  const cut = shape({ x: 0, y: 0, w: 40, h: 20 });
  const result = run({ ids: [bitmap.StaticID], cutId: cut.StaticID }, corel([bitmap, cut]));
  assert.equal(result.cut.boundsCovered, true);
  assert.equal(result.cut.covered, null);
});

test('a minimum bleed cannot pass when native resize and move are ignored', () => {
  const bitmap = shape({ x: 0, y: 0, w: 40, h: 20, type: 5 });
  bitmap.Duplicate = () => ({ ...shape({ x: 0, y: 0, w: 40, h: 20, type: 5 }), SetSize() {}, Move() {} });
  assert.throws(() => run({ ids: [bitmap.StaticID], bleedMm: 0.2 }, corel([bitmap])), /reaches only 0 mm/);
});

test('bleed arguments are checked before anything runs', async () => {
  const plain = shape({ x: 0, y: 0, w: 5, h: 5 });
  assert.throws(() => run({ document: 'name:Art', ids: [plain.StaticID] }, corel([plain])), /no solid fill/);
  assert.throws(() => buildBleedOperation('coreldraw_add_bleed', { ids: [1, 2], cutId: 2 }), /not part of the artwork/);
  const operation = await buildOperation('coreldraw_add_bleed', { document: 'name:Art', ids: [1] });
  assert.match(operation.code, /BeginCommandGroup\("MCP bleed"\)/);
  assert.match(operation.code, /"bleedMm":2/);
});
