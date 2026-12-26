import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { buildPrintSettingsOperation, printSettingsTools } from '../src/print-settings.mjs';
import { buildFontOperation } from '../src/fonts.mjs';
import { buildStyleOperation } from '../src/styles.mjs';
import { buildOperation, tools } from '../src/tools.mjs';

// Runs a native body with plain objects standing in for CorelDRAW.
function run(operation, context) {
  const args = operation.args ?? context.args;
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(function(){${operation.body}\n})()`, {
    describeDocument: () => ({ id: 'name:Art' }), describeShape: s => ({ shapeId: s.StaticID }), JSON, ...context, args,
  })));
}

const collection = items => ({ Count: items.length, Item: i => items[i - 1] });

function printDoc({ sticky = true } = {}) {
  const printers = [{ Name: 'Office Laser', Description: 'Laser', Ready: true, ColorEnabled: false }, { Name: 'Roland Print', Description: 'Wide', Ready: true, ColorEnabled: true }];
  const prepress = { CropMarks: true, RegistrationMarks: true, Mirror: false, Invert: false };
  const ps = {
    Printer: printers[0], Copies: 3, Collate: true, PrintRange: 0, PageRange: '1', PaperSize: 1, PaperOrientation: 2,
    PaperWidth: 215.9, PaperHeight: 279.4, PrintToFile: false, Layout: { PrintTiledPages: true }, Prepress: prepress, Options: { ColorMode: 0 },
    PrintOut() { throw new Error('printing must never be called'); },
  };
  if (!sticky) Object.defineProperty(prepress, 'RegistrationMarks', { get: () => true, set() {} });
  return { host: { Printers: collection(printers) }, doc: { PrintSettings: ps }, ps };
}

test('print settings never print', () => {
  for (const args of [{}, { document: 'name:Art', preset: 'print-and-cut', page: 2 }]) {
    const name = Object.keys(args).length ? 'coreldraw_set_print_settings' : 'coreldraw_get_print_settings';
    assert.doesNotMatch(buildPrintSettingsOperation(name, args).body, /PrintOut|\.Print\(/);
  }
  assert.equal(printSettingsTools.find(t => t.name === 'coreldraw_get_print_settings').annotations.readOnlyHint, true);
  assert.equal(printSettingsTools.find(t => t.name === 'coreldraw_set_print_settings').annotations.destructiveHint, false);
});

test('print settings read back printer, range, marks and the scale warning', () => {
  const { host, doc } = printDoc();
  const result = run(buildPrintSettingsOperation('coreldraw_get_print_settings', {}), { host, doc });
  const s = result.printSettings;
  assert.equal(s.printer, 'Office Laser');
  assert.deepEqual(s.printers.map(p => p.name), ['Office Laser', 'Roland Print']);
  assert.equal(s.printRange, 'document');
  assert.deepEqual([s.copies, s.tiledPages, s.cropMarks, s.paper.widthMm], [3, true, true, 215.9]);
  assert.equal(s.scale.readable, false);
  assert.match(s.scale.note, /As in document/);
});

test('print-and-cut preset sets one page, one copy and no tiling or marks, then verifies', () => {
  const { host, doc, ps } = printDoc();
  const operation = buildPrintSettingsOperation('coreldraw_set_print_settings', { document: 'name:Art', preset: 'print-and-cut', page: 2, printer: 'Roland Print' });
  assert.equal(operation.mutates, true);
  const result = run(operation, { host, doc });
  assert.equal(result.printed, false);
  assert.equal(ps.Printer.Name, 'Roland Print');
  assert.deepEqual([ps.PrintRange, ps.PageRange, ps.Copies, ps.Layout.PrintTiledPages], [3, '2', 1, false]);
  assert.deepEqual([ps.Prepress.CropMarks, ps.Prepress.RegistrationMarks, ps.Prepress.Mirror], [false, false, false]);
  assert.equal(result.before.copies, 3);
  assert.equal(result.printSettings.printRange, 'pages');
});

test('print settings fail when a value does not stick or the printer is unknown', () => {
  const stuck = printDoc({ sticky: false });
  const operation = buildPrintSettingsOperation('coreldraw_set_print_settings', { document: 'name:Art', registrationMarks: false });
  assert.throws(() => run(operation, stuck), /did not stick: registrationMarks is true, expected false/);
  const missing = buildPrintSettingsOperation('coreldraw_set_print_settings', { document: 'name:Art', printer: 'Nope' });
  assert.throws(() => run(missing, printDoc()), /Printer not found: Nope/);
});

test('print settings arguments are checked before anything runs', () => {
  const set = args => buildPrintSettingsOperation('coreldraw_set_print_settings', { document: 'name:Art', ...args });
  assert.throws(() => set({ preset: 'print-and-cut' }), /needs page/);
  assert.throws(() => set({ page: 2 }), /only with the print-and-cut preset/);
  assert.throws(() => set({ preset: 'print-and-cut', page: 2, copies: 2 }), /copies conflicts/);
  assert.throws(() => set({ printRange: 'pages' }), /pageRange is needed/);
  assert.throws(() => set({ pageRange: '1-2' }), /pageRange is needed/);
  assert.throws(() => set({}), /at least one setting/);
  assert.deepEqual(set({ preset: 'print-and-cut', page: 4, registrationMarks: false }).args.settings.pageRange, '4');
});

const fontHost = collection(['Helvetica', 'Arial', '@PingFang SC', 'Avenir Next', 'arial black']);
const text = (id, fonts, mainFont = fonts[0]) => ({ StaticID: id, Type: 6, Text: { Story: { Font: mainFont,
  Characters: collection(fonts.map(Font => ({ Font }))) } } });

test('font list filters, hides vertical variants and pages', () => {
  const operation = buildFontOperation('coreldraw_list_fonts', {});
  let result = run(operation, { host: { FontList: fontHost }, args: { query: 'ari' } });
  assert.deepEqual(result.fonts, ['Arial', 'arial black']);
  result = run(operation, { host: { FontList: fontHost }, args: { includeVertical: true, offset: 1, limit: 2 } });
  assert.deepEqual(result.fonts, ['Arial', 'arial black']);
  assert.equal(result.truncated, true);
  assert.equal(result.installedCount, 5);
});

test('document fonts reads mixed-font text in groups and flags missing fonts', () => {
  const group = { StaticID: 9, Type: 7, Shapes: collection([text(4, ['Helvetica', 'Helvetica', 'Brand Sans', 'Helvetica'])]) };
  const page = { Shapes: collection([text(3, ['Arial']), group, { StaticID: 5, Type: 3 }]) };
  const doc = { Pages: collection([page]), ActivePage: { Index: 1 } };
  const operation = buildFontOperation('coreldraw_document_fonts', { document: 'name:Art' });
  const result = run(operation, { host: { FontList: fontHost }, doc, args: {} });
  assert.deepEqual(result.fonts.map(f => [f.font, f.installed, f.shapeIds]), [['Arial', true, [3]], ['Brand Sans', false, [4]], ['Helvetica', true, [4]]]);
  assert.deepEqual(result.missing, ['Brand Sans']);
  assert.equal(result.status, 'fail');
  assert.equal(result.textObjects, 2);
  assert.throws(() => buildFontOperation('coreldraw_document_fonts', { allPages: true, pages: [1] }), /not both/);
});

test('document fonts falls back to the main font and reports it as incomplete', () => {
  const shape = { StaticID: 7, Type: 6, Text: { Story: { Font: 'Arial', get Characters() { throw new Error('unsupported'); } } } };
  const doc = { Pages: collection([{ Shapes: collection([shape]) }]), ActivePage: { Index: 1 } };
  const result = run(buildFontOperation('coreldraw_document_fonts', {}), { host: { FontList: fontHost }, doc, args: {} });
  assert.equal(result.status, 'unknown');
  assert.match(result.incomplete[0].reason, /only the main font/);
});

function styleSheet() {
  const styles = [{ Name: '~export~' }, { Name: 'Brand Fill', DisplayName: 'Brand Fill', IsStyleSet: false, BasedOn: null, CategoryName: 'fill' }];
  const sets = [{ Name: 'Heading Set', IsStyleSet: true, BasedOn: null }];
  const colors = [{ Name: 'Brand Blue', HexValue: '#143CC8' }];
  const calls = [];
  const sheet = {
    AllStyles: collection(styles), StyleSets: collection(sets), get AllColorStyles() { return collection(colors); },
    FindStyle: name => [...styles, ...sets].find(s => s.Name === name) ?? null,
    CreateStyleFromShape(shape, kind, name, replace) { calls.push(['style', shape.StaticID, kind, name, replace]); const s = { Name: name, IsStyleSet: false }; styles.push(s); return s; },
    CreateStyleSetFromShape(shape, name, replace) { calls.push(['set', shape.StaticID, name, replace]); const s = { Name: name, IsStyleSet: true }; sets.push(s); return s; },
    CreateColorStyle(name, color, replace) { calls.push(['color', name, color, replace]); colors.push({ Name: name, HexValue: color }); return null; },
  };
  return { sheet, calls };
}

test('style listing hides internal styles and includes sets and color styles', () => {
  const { sheet } = styleSheet();
  const result = run(buildStyleOperation('coreldraw_list_styles', {}), { doc: { StyleSheet: sheet }, args: {} });
  assert.deepEqual(result.styles.map(s => [s.name, s.category]), [['Brand Fill', 'fill']]);
  assert.deepEqual(result.styleSets.map(s => s.name), ['Heading Set']);
  assert.deepEqual(result.colorStyles, [{ name: 'Brand Blue', color: '#143CC8' }]);
  const methodName = { Name: { not: 'a string' }, HexValue: '#000000' };
  const unnamed = run(buildStyleOperation('coreldraw_list_styles', {}), { doc: { StyleSheet: { AllStyles: collection([]), AllColorStyles: collection([methodName]) } }, args: {} });
  assert.deepEqual(unnamed.colorStyles, [{ name: null, color: '#000000' }]);
});

test('styles are created from a shape with lowercase kinds and refuse duplicate names', () => {
  const { sheet, calls } = styleSheet();
  const shape = { StaticID: 12 };
  const operation = buildStyleOperation('coreldraw_create_style', {});
  assert.equal(operation.mutates, true);
  run(operation, { doc: { StyleSheet: sheet }, getShape: () => shape, args: { id: 12, name: 'Red', kind: 'fill' } });
  run(operation, { doc: { StyleSheet: sheet }, getShape: () => shape, args: { id: 12, name: 'Red Set', kind: 'set' } });
  assert.deepEqual(calls, [['style', 12, 'fill', 'Red', false], ['set', 12, 'Red Set', false]]);
  assert.throws(() => run(operation, { doc: { StyleSheet: sheet }, getShape: () => shape, args: { id: 12, name: 'Brand Fill', kind: 'fill' } }), /already exists/);
});

test('applying a style checks each shape is linked to it', () => {
  const { sheet } = styleSheet();
  const linked = { StaticID: 1, ApplyStyle(name) { this.Style = { BasedOn: { Name: name } }; } };
  const ignored = { StaticID: 2, ApplyStyle() { this.Style = { BasedOn: null }; } };
  const shapes = { 1: linked, 2: ignored };
  const operation = buildStyleOperation('coreldraw_apply_style', {});
  const ok = run(operation, { doc: { StyleSheet: sheet }, getShape: id => shapes[id], args: { name: 'Heading Set', ids: [1] } });
  assert.deepEqual(ok.shapes, [{ shapeId: 1 }]);
  assert.throws(() => run(operation, { doc: { StyleSheet: sheet }, getShape: id => shapes[id], args: { name: 'Heading Set', ids: [1, 2] } }), /did not link to shapes \[\{"shapeId":2,"linkedTo":null\}\]/);
  assert.throws(() => run(operation, { doc: { StyleSheet: sheet }, getShape: id => shapes[id], args: { name: 'Missing', ids: [1] } }), /No style named Missing/);
});

test('color styles are added once and verified by count', () => {
  const { sheet, calls } = styleSheet();
  const operation = buildStyleOperation('coreldraw_create_color_style', {});
  const color = hex => hex;
  const result = run(operation, { doc: { StyleSheet: sheet }, color, args: { name: 'Brand Red', color: '#c81e1e' } });
  assert.deepEqual(calls, [['color', 'Brand Red', '#c81e1e', false]]);
  assert.equal(result.colorStyleCount, 2);
  assert.throws(() => run(operation, { doc: { StyleSheet: sheet }, color, args: { name: 'Brand Blue', color: '#000000' } }), /already exists/);
});

test('new production tools are registered and build full native scripts', async () => {
  for (const name of ['coreldraw_get_print_settings', 'coreldraw_set_print_settings', 'coreldraw_list_fonts', 'coreldraw_document_fonts',
    'coreldraw_list_styles', 'coreldraw_create_style', 'coreldraw_apply_style', 'coreldraw_create_color_style']) {
    assert.ok(tools.some(t => t.name === name), name);
  }
  const operation = await buildOperation('coreldraw_set_print_settings', { document: 'name:Art', preset: 'print-and-cut', page: 1 });
  assert.match(operation.code, /BeginCommandGroup\("MCP print settings"\)/);
  assert.match(operation.code, /"pageRange":"1"/);
  assert.doesNotMatch(operation.code, /PrintOut/);
});

test('slow production tools ask for a longer timeout', async () => {
  for (const [name, args, seconds] of [
    ['coreldraw_list_fonts', {}, 120], ['coreldraw_document_fonts', {}, 120],
    ['coreldraw_get_print_settings', {}, 90], ['coreldraw_list_styles', {}, 90],
    ['coreldraw_create_barcode', { type: 'qr', data: 'x', x: 0, y: 0, width: 20 }, 90],
  ]) assert.equal((await buildOperation(name, args)).timeoutSeconds, seconds, name);
});

test('fonts missing from the CorelDRAW list are confirmed with macOS', async () => {
  const { confirmMissingFonts } = await import('../src/fonts.mjs');
  const native = { status: 'fail', incomplete: [], missing: ['Courier', 'Brand Sans'],
    fonts: [{ font: 'Brand Sans', installed: false }, { font: 'Courier', installed: false }, { font: 'Helvetica', installed: true }] };
  const asked = [];
  let result = await confirmMissingFonts(native, async names => { asked.push(...names); return { Courier: 'Courier', 'Brand Sans': null }; });
  assert.deepEqual(asked, ['Brand Sans', 'Courier']);
  assert.deepEqual(result.missing, ['Brand Sans']);
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.fonts.map(f => [f.font, f.installed, f.installedBy]), [['Brand Sans', false, undefined], ['Courier', true, 'macos'], ['Helvetica', true, 'corel']]);
  result = await confirmMissingFonts(native, async () => ({ Courier: 'Courier', 'Brand Sans': 'Brand Sans' }));
  assert.equal(result.status, 'pass');
  result = await confirmMissingFonts(native, async () => null);
  assert.equal(result.status, 'unknown');
  assert.match(result.macFontCheck, /unavailable/);
  const clean = { status: 'pass', incomplete: [], missing: [], fonts: [{ font: 'Helvetica', installed: true }] };
  assert.equal(await confirmMissingFonts(clean, () => { throw new Error('not called'); }), clean);
});

test('macOS font lookup finds hidden system fonts and rejects unknown names', { skip: process.platform !== 'darwin' }, async () => {
  const { macFontLookup } = await import('../src/fonts.mjs');
  const found = await macFontLookup(['Courier', 'Helvetica', 'MCP Missing Font Xyz', "Quote's \"Font\""]);
  assert.equal(found.Courier, 'Courier');
  assert.equal(found.Helvetica, 'Helvetica');
  assert.equal(found['MCP Missing Font Xyz'], null);
  assert.equal(found["Quote's \"Font\""], null);
});

test('preflight font failures for fonts macOS can open become unknown', async () => {
  const { confirmPreflightFonts, buildInspectionOperation } = await import('../src/inspection.mjs');
  assert.equal(buildInspectionOperation('coreldraw_production_preflight', {}).finish, undefined);
  assert.equal(buildInspectionOperation('coreldraw_production_preflight', { checkFonts: true }).finish, confirmPreflightFonts);
  const fontCheck = font => ({ status: 'fail', currentFontInstalled: false, font, reason: 'absent' });
  const result = {
    items: [{ shapeId: 1, checks: { fonts: fontCheck('Courier') } }, { shapeId: 2, checks: { fonts: fontCheck('Brand Sans') } }],
    checks: { fonts: { status: 'fail', pass: 0, fail: 2, unknown: 0 } }, counts: { pass: 0, fail: 2, unknown: 0 },
  };
  await confirmPreflightFonts(result, async () => ({ Courier: 'Courier', 'Brand Sans': null }));
  assert.deepEqual(result.items.map(i => i.checks.fonts.status), ['unknown', 'fail']);
  assert.deepEqual([result.checks.fonts.status, result.checks.fonts.fail, result.counts.unknown], ['fail', 1, 1]);
  await confirmPreflightFonts(result, async () => ({ 'Brand Sans': 'Brand Sans' }));
  assert.deepEqual([result.checks.fonts.status, result.checks.fonts.fail, result.counts.fail], ['unknown', 0, 0]);
});
