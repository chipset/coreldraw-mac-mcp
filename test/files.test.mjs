import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fileTools, buildFileOperation } from '../src/files.mjs';
async function directory(t) { const dir = await mkdtemp(join(tmpdir(), 'corel-files-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
function execute(body, context) { return vm.runInNewContext(`(function(){${body}})()`, context); }

test('file tools expose bounded schemas and save requires a document selector', () => {
  assert.equal(fileTools.length, 4);
  const save = fileTools.find(t => t.name === 'coreldraw_save_as');
  assert.ok(save.inputSchema.required.includes('document'));
  assert.equal(save.inputSchema.additionalProperties, false);
});

test('save pins source identity and confirms object count and native association', async t => {
  const dir = await directory(t), path = join(dir, 'art.cdr');
  const args = { document: 'name:Art', path };
  const operation = await buildFileOperation('coreldraw_save_as', args);
  assert.ok(operation);
  const doc = { Name: 'Art', FullFileName: '', ActivePage: { Shapes: { Count: 2 } }, SaveAs(target, options) { assert.equal(options.Overwrite, false); this.FullFileName = target; } };
  const result = execute(operation.body, { args, doc, page: doc.ActivePage, host: { CreateStructSaveAsOptions: () => ({}) }, describeDocument: d => ({ id: d.FullFileName ? 'path:' + d.FullFileName : 'name:' + d.Name, name: d.Name, fullFileName: d.FullFileName }) });
  assert.equal(result.sourceDocument.id, 'name:Art');
  assert.equal(result.document.id, 'path:' + path);
  assert.equal(result.shapeCountBefore, 2);
  assert.equal(result.shapeCountAfter, 2);
  assert.equal(operation.savePath, path);
  await assert.rejects(buildFileOperation('coreldraw_save_as', { path }), /document/i);
  await writeFile(path, 'sentinel');
  await assert.rejects(buildFileOperation('coreldraw_save_as', args), /already exists/i);
});

test('import requires newly selected object IDs and detects silent native no-op', async t => {
  const dir = await directory(t), path = join(dir, 'art.svg'); await writeFile(path, '<svg/>');
  const args = { path };
  const operation = await buildFileOperation('coreldraw_import_file', args);
  assert.ok(operation);
  const items = [{ StaticID: 4 }];
  const shapes = { get Count() { return items.length; }, Item(i) { return items[i - 1]; } };
  const doc = { selected: { Count: 0, Item() {} }, Selection() { return { Shapes: this.selected }; } };
  const importOptions = {};
  const context = { args, doc, host: { CreateStructImportOptions: () => importOptions }, page: { Shapes: shapes }, layer: { Import() {} }, describeShape: s => ({ id: s.StaticID }) };
  assert.throws(() => execute(operation.body, context), /import.*no new|import.*not verif/i);
  context.layer.Import = (path, filter, options) => { assert.equal(filter, 1345); assert.equal(options, importOptions); assert.equal(options.LinkBitmapExternally, false); const s = { StaticID: 5 }; items.push(s); doc.selected = { Count: 1, Item: () => s }; };
  const result = execute(operation.body, context);
  assert.equal(result.importedCount, 1);
  assert.equal(result.shapes[0].id, 5);
});

test('exports use staging output and documented format-specific methods', async t => {
  const dir = await directory(t);
  for (const format of ['png', 'pdf', 'svg']) {
    const args = { path: join(dir, 'art.' + format), format };
    const operation = await buildFileOperation('coreldraw_export_file', args);
    assert.ok(operation);
    const calls = [], exportOptions = {}, paletteOptions = {};
    const host = { CreateStructExportOptions: () => exportOptions, CreateStructPaletteOptions: () => paletteOptions };
    const doc = { PublishToPDF(...a) { calls.push(['pdf', ...a]); }, Export(...a) { calls.push([format, ...a]); } };
    const result = execute(operation.body, { args, host, doc, __corelOutputPath: '/private/stage.' + format, describeDocument: () => ({ id: 'name:Art' }) });
    assert.equal(result.exportedPath, '/private/stage.' + format);
    assert.equal(calls[0][0], format);
    assert.equal(calls[0][1], '/private/stage.' + format);
    if (format !== 'pdf') {
      assert.equal(calls[0][2], format === 'png' ? 802 : 1345);
      assert.equal(calls[0][3], 1);
      assert.equal(calls[0][4], exportOptions);
      assert.equal(calls[0][5], paletteOptions);
      assert.equal(exportOptions.Overwrite, false);
    }
    if (format === 'png') {
      assert.equal(exportOptions.ImageType, 4);
      assert.equal(exportOptions.ResolutionX, 144);
      assert.equal(exportOptions.AntiAliasingType, 1);
      assert.equal(exportOptions.Transparent, false);
    }
    assert.equal(operation.exportPath, args.path);
    assert.equal(operation.format, format);
  }
  await assert.rejects(buildFileOperation('coreldraw_export_file', { path: join(dir, 'bad.png'), format: 'pdf' }), /extension/i);
  const preview = await buildFileOperation('coreldraw_preview', { path: join(dir, 'preview.png') });
  assert.equal(preview.preview, true);
  assert.equal(preview.format, 'png');
});

test('TIFF, JPEG, EPS and DXF exports use the type-library filters and raster color', async t => {
  const dir = await directory(t);
  const cases = [
    ['tiff', 'art.tif', 772, { imageColor: 'cmyk', dpi: 300 }, 5],
    ['tiff', 'art2.tiff', 772, {}, 4],
    ['jpeg', 'art.jpg', 774, { imageColor: 'grayscale' }, 2],
    ['eps', 'art.eps', 1289, {}],
    ['dxf', 'art.dxf', 1296, {}],
  ];
  for (const [format, file, filter, extra, imageType] of cases) {
    const args = { path: join(dir, file), format, ...extra };
    const operation = await buildFileOperation('coreldraw_export_file', args);
    const calls = [], exportOptions = {};
    const host = { CreateStructExportOptions: () => exportOptions, CreateStructPaletteOptions: () => ({}) };
    const doc = { Export(...a) { calls.push(a); } };
    execute(operation.body, { args, host, doc, __corelOutputPath: '/private/stage', describeDocument: () => ({ id: 'name:Art' }) });
    assert.equal(calls[0][1], filter);
    assert.equal(calls[0][2], 1);
    assert.equal(exportOptions.ImageType, imageType);
    assert.equal(operation.imageColor, imageType ? extra.imageColor ?? 'rgb' : undefined);
    if (extra.dpi) assert.equal(exportOptions.ResolutionX, extra.dpi);
  }
  await assert.rejects(buildFileOperation('coreldraw_export_file', { path: join(dir, 'x.png'), format: 'tiff' }), /\.tif or \.tiff/);
  await assert.rejects(buildFileOperation('coreldraw_export_file', { path: join(dir, 'x.eps'), format: 'eps', dpi: 300 }), /PNG, TIFF and JPEG/);
  await assert.rejects(buildFileOperation('coreldraw_export_file', { path: join(dir, 'x.png'), format: 'png', imageColor: 'cmyk' }), /PNG is always RGB/);
  await assert.rejects(buildFileOperation('coreldraw_export_file', { path: join(dir, 'x.jpg'), format: 'jpeg', transparent: true }), /no transparency/);
  const schema = fileTools.find(tool => tool.name === 'coreldraw_export_file').inputSchema;
  assert.deepEqual(schema.properties.format.enum, ['png', 'tiff', 'jpeg', 'svg', 'eps', 'dxf', 'pdf']);
});

test('selection-only SVG, PNG and PNG preview dispatch the native selection range', async t => {
  const dir = await directory(t);
  for (const [name, format, nativeFilter] of [
    ['coreldraw_export_file', 'svg', 1345],
    ['coreldraw_export_file', 'png', 802],
    ['coreldraw_preview', 'png', 802],
  ]) {
    const args = { document: 'path:/private/Art.cdr', path: join(dir, name + '.' + format), scope: 'selection',
      ...(name === 'coreldraw_export_file' ? { format } : {}),
      ...(format === 'png' ? { dpi: 300, transparent: true } : {}) };
    const schema = fileTools.find(tool => tool.name === name).inputSchema;
    assert.deepEqual(schema.properties.scope.enum, ['page', 'selection']);
    const op = await buildFileOperation(name, args);
    const selection = { Shapes: { Count: 2 } };
    const calls = [];
    const doc = { Name: 'Art', FullFileName: '/private/Art.cdr', Selection: () => selection,
      Export(...parts) { calls.push(parts); } };
    const host = { ActiveDocument: { Name: doc.Name, FullFileName: doc.FullFileName },
      CreateStructExportOptions: () => ({}), CreateStructPaletteOptions: () => ({}) };
    const result = execute(op.body, { args, doc, host, __corelOutputPath: '/private/stage.' + format,
      describeDocument: () => ({ id: args.document }) });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 3), ['/private/stage.' + format, nativeFilter, 2]);
    assert.equal(calls[0][3].Overwrite, false);
    if (format === 'png') {
      assert.equal(calls[0][3].ResolutionX, 300);
      assert.equal(calls[0][3].Transparent, true);
    }
    assert.equal(result.scope, 'selection');
    assert.equal(result.selectionCount, 2);
    assert.equal(selection.Shapes.Count, 2);
    assert.equal(op.preview, name === 'coreldraw_preview');
    assert.equal(op.mutates, false);
  }
});

test('explicit page scope uses the same export range with an empty selection', async t => {
  const dir = await directory(t);
  const args = { path: join(dir, 'art.svg'), format: 'svg', scope: 'page' };
  const op = await buildFileOperation('coreldraw_export_file', args);
  const doc = { Selection() { assert.fail('Page export must not require a selection'); },
    Export(_path, _format, range) { assert.equal(range, 1); } };
  const host = { CreateStructExportOptions: () => ({}), CreateStructPaletteOptions: () => ({}) };
  const result = execute(op.body, { args, doc, host, __corelOutputPath: '/private/stage.svg', describeDocument: () => ({}) });
  assert.equal(result.format, 'svg');
});

test('selection export fails before native export if the target is inactive or the selection is empty', async t => {
  const dir = await directory(t);
  const args = { path: join(dir, 'art.png'), format: 'png', scope: 'selection' };
  const op = await buildFileOperation('coreldraw_export_file', args);
  const doc = { Name: 'Art', FullFileName: '/private/Art.cdr', Selection: () => ({ Shapes: { Count: 0 } }),
    Export() { assert.fail('An unverified selection must not be exported'); } };
  const host = { ActiveDocument: { Name: 'Art', FullFileName: '/different/Art.cdr' } };
  const context = { args, doc, host, __corelOutputPath: '/private/stage.png' };
  assert.throws(() => execute(op.body, context), /active document/i);
  host.ActiveDocument = doc;
  assert.throws(() => execute(op.body, context), /no selected objects/i);
  doc.Selection = () => null;
  assert.throws(() => execute(op.body, context), /selection.*unavailable/i);
  await assert.rejects(buildFileOperation('coreldraw_export_file', { ...args, scope: 'all' }), /scope/i);
  await assert.rejects(buildFileOperation('coreldraw_export_file', { ...args, format: 'pdf', path: join(dir, 'art.pdf') }), /pdf.scope/i);
});

test('PDF print preset applies verified settings and restores coupled Corel settings after publishing', async t => {
  const dir = await directory(t);
  const args = {
    path: join(dir, 'press.pdf'), format: 'pdf',
    pdf: { preset: 'pdfx-4', scope: 'range', pageRange: '2-3', spotColors: 'preserve', bleedMm: 3, cropMarks: true, colorDpi: 300 },
  };
  const operation = await buildFileOperation('coreldraw_export_file', args);
  const initial = { pdfVersion: 8, ColorMode: 0, OutputSpotColorsAs: 1, EmbedFonts: false, Overprints: false,
    PublishRange: 0, PageRange: '1', Bleed: 0, IncludeBleed: false, CropMarks: false,
    GrayResolution: 98, ColorResolution: 150, DownsampleColor: false };
  const backing = { ...initial };
  const settings = new Proxy(backing, {
    set(object, key, value) {
      object[key] = value;
      if (key === 'pdfVersion') object.GrayResolution = 300;
      return true;
    },
  });
  let exportedSettings;
  const doc = { PDFSettings: settings, Pages: { Count: 3 }, PublishToPDF() { exportedSettings = { ...settings }; } };
  const result = execute(operation.body, { args, doc, __corelOutputPath: '/private/press.pdf', describeDocument: () => ({ id: 'name:Art' }) });
  const expected = { pdfVersion: 10, ColorMode: 1, OutputSpotColorsAs: 0, EmbedFonts: true, Overprints: true,
    PublishRange: 3, PageRange: '2-3', Bleed: 300, IncludeBleed: true, CropMarks: true, ColorResolution: 300, DownsampleColor: true };
  assert.deepEqual(JSON.parse(JSON.stringify(result.pdfSettingsApplied)), expected);
  assert.deepEqual(exportedSettings, { ...expected, GrayResolution: 300 });
  assert.deepEqual(backing, initial);
  assert.equal(result.separationVerified, false);
  assert.equal(operation.mutates, false);
});

test('PDF refuses invalid range, unavailable setting, and silent setter before publishing', async t => {
  const dir = await directory(t);
  const base = { path: join(dir, 'press.pdf'), format: 'pdf' };
  const inputs = [
    [{ scope: 'range', pageRange: '2-4' }, { PublishRange: 0, PageRange: '1' }, /outside the selected document/],
    [{ scope: 'selection' }, { PublishRange: 0 }, /No selected objects/],
    [{ textAsCurves: true }, {}, /setting unavailable: TextAsCurves/],
    [{ colorMode: 'cmyk', textAsCurves: true }, new Proxy({ ColorMode: 0, TextAsCurves: false }, {
      set(object, key, value) { if (key !== 'TextAsCurves') object[key] = value; return true; },
    }), /setting was not accepted: TextAsCurves/],
  ];
  for (const [pdf, PDFSettings, error] of inputs) {
    const args = { ...base, pdf };
    const operation = await buildFileOperation('coreldraw_export_file', args);
    const before = { ...PDFSettings };
    const doc = { Pages: { Count: 3 }, PDFSettings, Selection: () => ({ Shapes: { Count: 0 } }), PublishToPDF() { assert.fail('sent an unverified PDF'); } };
    assert.throws(() => execute(operation.body, { args, doc, __corelOutputPath: '/private/press.pdf' }), error);
    assert.deepEqual({ ...PDFSettings }, before);
  }
  await assert.rejects(buildFileOperation('coreldraw_export_file', { ...base, pdf: { scope: 'page', pageRange: '2-4' } }), /range scope/);
  await assert.rejects(buildFileOperation('coreldraw_export_file', { ...base, path: join(dir, 'press.svg'), format: 'svg', pdf: {} }), /only for PDF/);
});

test('PDF restoration also runs after native publishing failure', async t => {
  const dir = await directory(t);
  const args = { path: join(dir, 'press.pdf'), format: 'pdf', pdf: { spotColors: 'preserve' } };
  const operation = await buildFileOperation('coreldraw_export_file', args);
  const PDFSettings = { OutputSpotColorsAs: 1 };
  const doc = { PDFSettings, PublishToPDF() { assert.equal(PDFSettings.OutputSpotColorsAs, 0); throw new Error('native publishing failed'); } };
  assert.throws(() => execute(operation.body, { args, doc, __corelOutputPath: '/private/press.pdf' }), /native publishing failed/);
  assert.equal(PDFSettings.OutputSpotColorsAs, 1);
});

test('native methods may be callable even when a JS typeof lookup reports undefined', async t => {
  const dir = await directory(t);
  const op = await buildFileOperation('coreldraw_export_file', { path: join(dir, 'art.svg'), format: 'svg' });
  // Corel native methods are not reflected as JavaScript functions; generated
  // code must invoke them and report an unsupported failure on invocation.
  assert.doesNotMatch(op.body, /typeof\s+doc\.Export/);
  assert.throws(() => execute(op.body, { args: {}, host: {}, doc: {}, __corelOutputPath: '/tmp/stage.svg' }), /SVG export.*unsupported/i);
});
