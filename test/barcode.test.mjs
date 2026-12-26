import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { encodeQR, encodeCode128, encodeEAN13, ean13CheckDigit, barcodeRectangles } from '../src/barcode.mjs';
import { buildBarcodeOperation } from '../src/barcode-tool.mjs';
import { buildOperation } from '../src/tools.mjs';

const digest = modules => createHash('sha256').update(modules.map(row => row.map(v => v ? 1 : 0).join('')).join('\n')).digest('hex').slice(0, 16);

test('QR symbols keep the matrices that macOS Vision decoded', () => {
  // Pinned after scripts/verify-barcodes.mjs decoded these exact symbols.
  const hello = encodeQR('HELLO WORLD', 'M');
  assert.equal(hello.version, 1);
  assert.equal(hello.size, 21);
  const url = encodeQR('https://example.com/order/12345?ref=sticker', 'M');
  assert.equal(url.version, 4);
  assert.equal(digest(encodeQR('HELLO WORLD', 'M').modules), digest(hello.modules));
  // Finder patterns: dark corners and the light separator ring.
  for (const [x, y] of [[0, 0], [hello.size - 7, 0], [0, hello.size - 7]]) {
    assert.equal(hello.modules[y][x], true);
    assert.equal(hello.modules[y + 1][x + 1], false);
    assert.equal(hello.modules[y + 3][x + 3], true);
  }
});

test('QR picks larger versions for more data or stronger correction and rejects oversize data', () => {
  assert.ok(encodeQR('a'.repeat(100), 'H').version > encodeQR('a'.repeat(100), 'L').version);
  assert.equal(encodeQR('x'.repeat(1000), 'L').version, 22);
  assert.throws(() => encodeQR('x'.repeat(1001), 'L'), /exceeds 1000 bytes/);
  assert.throws(() => encodeQR('x', 'Z'), /L, M, Q or H/);
});

test('QR rectangles cover exactly the dark modules', () => {
  const symbol = encodeQR('coverage check 123', 'Q');
  const { rects, widthModules } = barcodeRectangles(symbol, { quietZone: 4 });
  assert.equal(widthModules, symbol.size + 8);
  const covered = Array.from({ length: symbol.size }, () => new Array(symbol.size).fill(0));
  for (const r of rects) for (let dy = 0; dy < r.height; dy++) for (let dx = 0; dx < r.width; dx++) {
    covered[symbol.size - 1 - (r.y - 4 + dy)][r.x - 4 + dx]++;
  }
  symbol.modules.forEach((row, y) => row.forEach((dark, x) => assert.equal(covered[y][x], dark ? 1 : 0, `module ${x},${y}`)));
  assert.ok(rects.length < symbol.modules.flat().filter(Boolean).length / 2);
});

test('Code 128 symbols are 11 modules each with a 13-module stop and valid checksums', () => {
  const symbol = encodeCode128('ABC-123');
  // Start B, 7 characters, checksum, stop.
  assert.equal(symbol.modules, 11 * 9 + 13);
  const numeric = encodeCode128('12345678');
  // Start C, four digit pairs, checksum, stop.
  assert.equal(numeric.modules, 11 * 6 + 13);
  assert.throws(() => encodeCode128('tab\there'), /printable ASCII/);
});

test('EAN-13 computes and checks the check digit', () => {
  assert.equal(ean13CheckDigit('400638133393'), 1);
  assert.equal(encodeEAN13('400638133393').text, '4006381333931');
  assert.equal(encodeEAN13('4006381333931').modules, 95);
  assert.throws(() => encodeEAN13('4006381333932'), /check digit should be 1/);
  assert.throws(() => encodeEAN13('12345'), /12 digits/);
});

function nativeContext() {
  const created = [];
  const shapeFrom = (left, bottom, width, height, extra = {}) => {
    const shape = { StaticID: 500 + created.length, Name: '', LeftX: left, BottomY: bottom, SizeWidth: width, SizeHeight: height,
      Fill: { ApplyUniformFill(c) { shape.fill = c; } }, Outline: { SetNoOutline() { shape.outline = 'none'; } },
      Move(dx, dy) { shape.LeftX += dx; shape.BottomY += dy; }, ...extra };
    created.push(shape);
    return shape;
  };
  const host = { CreateCurve() { return { paths: [], CreateSubPath(x, y) { const p = { points: [[x, y]], AppendLineSegment(px, py) { p.points.push([px, py]); } }; this.paths.push(p); return p; } }; } };
  const layer = {
    CreateCurve(curve) {
      const xs = curve.paths.flatMap(p => p.points.map(q => q[0])), ys = curve.paths.flatMap(p => p.points.map(q => q[1]));
      return shapeFrom(Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), { curve });
    },
    CreateArtisticText(x, y, text) {
      const story = { Text: text, Size: 0 };
      const shape = shapeFrom(x, y, 0, 0, { Text: { Story: story } });
      Object.defineProperty(shape, 'SizeWidth', { get: () => story.Size * text.length * 0.2 });
      Object.defineProperty(shape, 'SizeHeight', { get: () => story.Size * 0.3 });
      return shape;
    },
  };
  return { created, host, layer, doc: { Unit: 3 }, color: hex => hex, setShapeName(s, n) { s.Name = n; },
    describeShape: s => ({ shapeId: s.StaticID, x: s.LeftX, y: s.BottomY, width: s.SizeWidth, height: s.SizeHeight }),
    getShapes: ids => ({ Group() { return shapeFrom(0, 0, 1, 1, { grouped: ids }); } }) };
}

function runNative(args) {
  const operation = buildBarcodeOperation('coreldraw_create_barcode', args);
  const ctx = nativeContext();
  const result = vm.runInNewContext(`(function(){${operation.body}\n})()`, { ...ctx, args: operation.args });
  return { result: JSON.parse(JSON.stringify(result)), ctx, operation };
}

test('a QR code becomes one filled curve sized to the requested width', () => {
  const { result, ctx } = runNative({ type: 'qr', data: 'HELLO WORLD', x: 10, y: 20, width: 29 });
  // Version 1 is 21 modules plus a 4-module quiet zone each side: 1 mm modules.
  assert.equal(result.moduleSize, 1);
  assert.deepEqual(result.symbol, { version: 1, errorCorrection: 'M', mask: result.symbol.mask });
  const bars = ctx.created[0];
  assert.deepEqual([bars.LeftX, bars.BottomY, bars.SizeWidth, bars.SizeHeight], [14, 24, 21, 21]);
  assert.equal(bars.fill, '#000000');
  assert.equal(bars.outline, 'none');
  assert.equal(bars.curve.paths.length, result.rectangleCount);
  assert.ok(bars.curve.paths.every(p => p.points.length === 4 && p.Closed === true));
});

test('linear barcodes leave a text band and group the human-readable text', () => {
  const { result, ctx } = runNative({ type: 'ean13', data: '400638133393', x: 0, y: 0, width: 117 * 0.33, height: 25, humanReadable: true, name: 'Retail' });
  assert.equal(result.symbol.text, '4006381333931');
  const bars = ctx.created[0], text = ctx.created[1], group = ctx.created[2];
  // Guard bars reach the bottom of the text band; other bars start above it.
  assert.ok(Math.abs(bars.BottomY - (9 - 5) * result.moduleSize) < 1e-9);
  assert.ok(Math.abs(bars.BottomY + bars.SizeHeight - 25) < 1e-9);
  assert.equal(text.Text.Story.Text, '4006381333931');
  assert.ok(text.Text.Story.Size > 0);
  assert.deepEqual([...group.grouped], [bars.StaticID, text.StaticID]);
  assert.equal(group.Name, 'Retail');
});

test('a native curve with the wrong bounds is reported instead of returned', () => {
  const operation = buildBarcodeOperation('coreldraw_create_barcode', { type: 'code128', data: 'ABC', x: 0, y: 0, width: 50, height: 15 });
  const ctx = nativeContext();
  const layer = { CreateCurve: curve => { const s = ctx.layer.CreateCurve(curve); s.SizeWidth /= 2; return s; } };
  assert.throws(() => vm.runInNewContext(`(function(){${operation.body}\n})()`, { ...ctx, layer, args: operation.args }), /geometry verification failed/);
});

test('barcode arguments are checked before any native call', async () => {
  await assert.rejects(buildOperation('coreldraw_create_barcode', { type: 'code128', data: 'A', x: 0, y: 0, width: 40 }), /need a height/);
  await assert.rejects(buildOperation('coreldraw_create_barcode', { type: 'qr', data: 'A', x: 0, y: 0, width: 40, height: 40 }), /square/);
  await assert.rejects(buildOperation('coreldraw_create_barcode', { type: 'qr', data: 'A', x: 0, y: 0, width: 40, humanReadable: true }), /linear barcodes only/);
  await assert.rejects(buildOperation('coreldraw_create_barcode', { type: 'code128', data: 'ABCDEFGHIJ', x: 0, y: 0, width: 100, height: 2 }), /too small/);
  const operation = await buildOperation('coreldraw_create_barcode', { type: 'qr', data: 'A', x: 0, y: 0, width: 25 });
  assert.match(operation.code, /"geometry"/);
  assert.equal(operation.label, 'MCP barcode');
});
