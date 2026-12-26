import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { deflateSync } from 'node:zlib';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'coreldraw-cut-contour-'));
process.env.CORELDRAW_DATA_DIR = dataDir;
const { buildCutContourOperation, pdfHasSeparation, pdfName, spotPaletteXml } = await import('../src/cut-contour.mjs');
const { buildOperation, tools } = await import('../src/tools.mjs');

const collection = items => ({ Count: items.length, Item: i => items[i - 1] });

test('the generated palette declares one spot ink with a CMYK preview', () => {
  const xml = spotPaletteXml('CutContour', '#FF00FF');
  assert.match(xml, /<cs name="CutContour" fixedID="0"><color cs="CMYK" tints="0,1,0,0"\/><\/cs>/);
  assert.match(xml, /<color cs="CutContour" tints="1" name="CutContour"\/>/);
  assert.equal(xml, spotPaletteXml('CutContour', '#FF00FF'), 'the palette guid is stable');
  assert.notEqual(xml.match(/guid="([^"]+)"/)[1], spotPaletteXml('PerfCutContour', '#FF00FF').match(/guid="([^"]+)"/)[1]);
});

test('PDF separation names are found in plain and compressed objects', () => {
  assert.equal(pdfName('Cut Contour'), '/Cut#20Contour');
  const plain = Buffer.from('%PDF-1.4\n5 0 obj [/Separation /CutContour /DeviceCMYK 6 0 R] endobj\n%%EOF');
  assert.equal(pdfHasSeparation(plain, 'CutContour'), true);
  assert.equal(pdfHasSeparation(plain, 'Cut'), false, 'a longer name is not a match');
  const packed = deflateSync(Buffer.from('<</CS0 [/Separation/PerfCutContour/DeviceCMYK 9 0 R]>>'));
  const compressed = Buffer.concat([Buffer.from('%PDF-1.6\n7 0 obj <</Type/ObjStm/Filter/FlateDecode>>stream\n'), packed, Buffer.from('\nendstream endobj\n%%EOF')]);
  assert.equal(pdfHasSeparation(compressed, 'PerfCutContour'), true);
  assert.equal(pdfHasSeparation(compressed, 'CutContour'), false);
});

function corel({ spotWorks = true } = {}) {
  const opened = [];
  const palette = { FileName: '', Identifier: 'palette-123' };
  const makeColor = () => ({ IsSpot: false, SpotColorName: '', SpotAssignByName(identifier, name, tint) {
    assert.deepEqual([identifier, tint], ['palette-123', 100]);
    if (spotWorks) { this.IsSpot = true; this.SpotColorName = name; }
  } });
  const shape = (StaticID, Type = 3) => ({ StaticID, Type, OverprintOutline: false,
    Fill: { Type: 1, ApplyNoFill() { this.Type = 0; } }, Outline: { Type: 0, Width: 0, Color: null } });
  const cuts = [shape(11), shape(12)];
  const group = { StaticID: 10, Type: 7, Shapes: collection(cuts) };
  const layer = { Name: 'Cut Lines', Shapes: collection([group]) };
  const host = {
    ConvertUnits: (v, from, to) => { assert.deepEqual([from, to], [3, 1]); return v / 25.4; },
    Palettes: { Count: 0, Item() {}, Open(path) { opened.push(path); palette.FileName = path; return palette; } },
    CreateRGBColor: makeColor, OutlineStyles: { Item: () => 'solid' },
  };
  return { host, doc: { Unit: 1 }, page: { Layers: collection([{ Name: 'Art' }, layer]) }, cuts, opened, shape };
}

function run(operation, context) {
  return vm.runInNewContext(`(function(){${operation.body}\n})()`, {
    describeDocument: () => ({ id: 'name:Art' }), getShape: id => context.cuts.find(c => c.StaticID === id), JSON, Math, ...context, args: operation.args,
  });
}

test('mark cut contour writes the palette, opens it and puts the spot ink on every cut line', async () => {
  const operation = await buildCutContourOperation('coreldraw_mark_cut_contour', { document: 'name:Art', cutLayer: 'cut lines' });
  assert.equal(operation.mutates, true);
  assert.match(readFileSync(operation.args.palettePath, 'utf8'), /name="CutContour"/);
  const context = corel();
  const result = run(operation, context);
  assert.deepEqual(context.opened, [operation.args.palettePath]);
  assert.equal(result.count, 2);
  assert.equal(result.overprintAll, true);
  for (const cut of context.cuts) {
    assert.equal(cut.Fill.Type, 0);
    assert.equal(cut.Outline.Color.SpotColorName, 'CutContour');
    assert.ok(Math.abs(cut.Outline.Width - 0.1 / 25.4) < 1e-12);
  }
});

test('mark cut contour fails safely when CorelDRAW does not make a spot color', async () => {
  const operation = await buildCutContourOperation('coreldraw_mark_cut_contour', { document: 'name:Art', ids: [11], spotName: 'PerfCutContour' });
  assert.throws(() => run(operation, corel({ spotWorks: false })), /did not create a PerfCutContour spot color/);
  const text = corel();
  text.cuts.push(text.shape(13, 6));
  const textOperation = await buildCutContourOperation('coreldraw_mark_cut_contour', { document: 'name:Art', ids: [11, 13] });
  assert.throws(() => run(textOperation, text), /bitmap or text[\s\S]*Nothing was changed/);
  assert.equal(text.cuts[0].Outline.Color, null, 'the valid shape was left alone');
  await assert.rejects(buildCutContourOperation('coreldraw_mark_cut_contour', { document: 'name:Art' }), /exactly one of ids or cutLayer/);
});

test('cut contour PDF export keeps spot colors and overprints, then checks the file', async () => {
  const path = join(dataDir, 'job.pdf');
  const operation = await buildOperation('coreldraw_export_cut_contour_pdf', { document: 'name:Art', path });
  assert.equal(operation.exportPath, path);
  assert.equal(operation.format, 'pdf');
  assert.match(operation.code, /"OutputSpotColorsAs":0/);
  assert.match(operation.code, /"Overprints":true/);
  assert.match(operation.code, /"PublishRange":1/);
  writeFileSync(path, '%PDF-1.4\n[/Separation /CutContour /DeviceCMYK 1 0 R]\n%%EOF');
  assert.deepEqual((await operation.finish({ path })).spotColor, { name: 'CutContour', found: true });
  const bare = join(dataDir, 'bare.pdf');
  writeFileSync(bare, '%PDF-1.4\n%%EOF');
  await assert.rejects(operation.finish({ path: bare }), /has no CutContour spot color/);
  assert.ok(tools.some(t => t.name === 'coreldraw_mark_cut_contour'));
});
