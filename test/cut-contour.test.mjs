import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'coreldraw-cut-contour-'));
process.env.CORELDRAW_DATA_DIR = dataDir;
const { buildCutContourOperation, spotPaletteXml } = await import('../src/cut-contour.mjs');
const { buildOperation, tools } = await import('../src/tools.mjs');

const collection = items => ({ Count: items.length, Item: i => items[i - 1] });

test('the generated palette declares one spot ink with a CMYK preview', () => {
  const xml = spotPaletteXml('CutContour', '#FF00FF');
  assert.match(xml, /<cs name="CutContour" fixedID="0"><color cs="CMYK" tints="0,1,0,0"\/><\/cs>/);
  assert.match(xml, /<color cs="CutContour" tints="1" name="CutContour"\/>/);
  assert.equal(xml, spotPaletteXml('CutContour', '#FF00FF'), 'the palette guid is stable');
  assert.notEqual(xml.match(/guid="([^"]+)"/)[1], spotPaletteXml('PerfCutContour', '#FF00FF').match(/guid="([^"]+)"/)[1]);
});

function corel({ spotWorks = true } = {}) {
  const opened = [];
  const palette = { FileName: '', Identifier: 'palette-123' };
  const makeColor = () => ({ IsSpot: false, SpotColorName: '', SpotAssignByName(identifier, name, tint) {
    assert.deepEqual([identifier, tint], ['palette-123', 100]);
    if (spotWorks) { this.IsSpot = true; this.SpotColorName = name; this.Tint = tint; }
  } });
  const layer = { Name: 'Cut Lines', Printable: true, Visible: true };
  const shape = (StaticID, Type = 3) => ({ StaticID, Type, OverprintOutline: false,
    Layer: layer, Fill: { Type: 1, ApplyNoFill() { this.Type = 0; } },
    Outline: { Type: 0, Width: 0, Color: null, set Style(value) { if (value === 'solid') this.Type = 1; } } });
  const cuts = [shape(11), shape(12)];
  const group = { StaticID: 10, Type: 7, Shapes: collection(cuts) };
  layer.Shapes = collection([group]);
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

test('mark verifies that every target is on a printable visible layer before editing', async () => {
  const operation = await buildCutContourOperation('coreldraw_mark_cut_contour', { document: 'name:Art', ids: [11, 12] });
  for (const property of ['Printable', 'Visible']) {
    const context = corel();
    context.cuts[1].Layer = { ...context.cuts[1].Layer, [property]: false };
    assert.throws(() => run(operation, context), /printable.*visible/);
    assert.equal(context.cuts[0].Fill.Type, 1);
    assert.equal(context.opened.length, 0);
  }
});

test('mark rejects unverified overprint, invisible outline and silently retained fill', async () => {
  const operation = await buildCutContourOperation('coreldraw_mark_cut_contour', { document: 'name:Art', ids: [11] });
  const blocked = corel(), invisible = corel(), filled = corel();
  Object.defineProperty(blocked.cuts[0], 'OverprintOutline', { set() {}, get() { return false; } });
  Object.defineProperty(invisible.cuts[0].Outline, 'Style', { set() {} });
  filled.cuts[0].Fill.ApplyNoFill = () => {};
  for (const context of [blocked, invisible, filled]) assert.throws(() => run(operation, context), /verify|verified/);
  const keep = await buildCutContourOperation('coreldraw_mark_cut_contour', { document: 'name:Art', ids: [11], keepFill: true });
  assert.equal(run(keep, filled).count, 1);
});

test('cut contour PDF export requires a verified named stroke on each page', async t => {
  const path = join(dataDir, 'job.pdf');
  const previous = process.env.CORELDRAW_HELPER;
  t.after(() => { if (previous === undefined) delete process.env.CORELDRAW_HELPER; else process.env.CORELDRAW_HELPER = previous; });
  const helper = join(dataDir, 'spot-helper.mjs');
  writeFileSync(helper, `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
if (process.argv[2] !== 'verify-spot' || process.argv[4] !== 'CutContour') throw Error('Invalid arguments');
console.log(readFileSync(process.argv[3], 'utf8'));`, { mode: 0o700 });
  process.env.CORELDRAW_HELPER = helper;
  const operation = await buildOperation('coreldraw_export_cut_contour_pdf', { document: 'name:Art', path });
  assert.equal(operation.exportPath, path);
  assert.equal(operation.format, 'pdf');
  assert.match(operation.code, /"OutputSpotColorsAs":0/);
  assert.match(operation.code, /"Overprints":true/);
  assert.match(operation.code, /"PublishRange":1/);
  const report = pages => writeFileSync(path, JSON.stringify({ ok: true, name: 'CutContour', pages }));
  const valid = { page: 1, alias: 'Ink', tint: 1, stroke: true };
  report([valid]);
  assert.deepEqual((await operation.finish({ path })).spotColor, { name: 'CutContour', found: true, pages: [valid] });
  report([valid, { page: 2, stroke: false }]);
  await assert.rejects(operation.finish({ path }), /page.*2/i);
  report([{ page: 1, stroke: null, reason: 'Unsupported layout' }]);
  const unsupported = await operation.finish({ path });
  assert.equal(unsupported.status, 'failed');
  assert.equal(unsupported.spotColor.found, null);
  writeFileSync(path, JSON.stringify({ ok: false, error: 'Invalid run arguments' }));
  const old = await operation.finish({ path });
  assert.equal(old.status, 'failed');
  assert.match(old.spotColor.note, /rebuild/i);
  assert.ok(tools.some(t => t.name === 'coreldraw_mark_cut_contour'));
});
