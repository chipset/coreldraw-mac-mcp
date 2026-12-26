import { defineTool } from './tool-schema.mjs';
import { lstat, access } from 'node:fs/promises';
import { assertNewOutput } from './output-path.mjs';
import { constants } from 'node:fs';
import { extname, isAbsolute } from 'node:path';

const filePath = { type: 'string', minLength: 1, maxLength: 4096 };
const dpi = { type: 'integer', minimum: 36, maximum: 1200 };
const pixels = { type: 'integer', minimum: 1, maximum: 16384 };
const raster = { dpi, width: pixels, height: pixels, transparent: { type: 'boolean' },
  imageColor: { type: 'string', enum: ['rgb', 'cmyk', 'grayscale'], description: 'TIFF and JPEG only. Defaults to rgb.' } };
// cdrFilter values from the CorelDRAW type library (VGCore cdrFilter enum).
export const exportFormats = {
  png: { filter: 802, extensions: ['png'], raster: true },
  tiff: { filter: 772, extensions: ['tif', 'tiff'], raster: true },
  jpeg: { filter: 774, extensions: ['jpg', 'jpeg'], raster: true },
  svg: { filter: 1345, extensions: ['svg'] },
  eps: { filter: 1289, extensions: ['eps'] },
  dxf: { filter: 1296, extensions: ['dxf'] },
  pdf: { extensions: ['pdf'] },
};
// cdrImageType values for raster export.
const imageTypes = { rgb: 4, cmyk: 5, grayscale: 2 };
const enumeration = (...values) => ({ type: 'string', enum: values });
const pngSvgScope = enumeration('page', 'selection');
const flag = { type: 'boolean' };
const pdf = { type: 'object', additionalProperties: false, properties: {
  preset: enumeration('screen', 'pdfx-1a', 'pdfx-4'),
  scope: enumeration('document', 'page', 'selection', 'range'),
  pageRange: { type: 'string', minLength: 1, maxLength: 500, pattern: '^[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*$' },
  colorMode: enumeration('rgb', 'cmyk', 'grayscale', 'native'),
  spotColors: enumeration('preserve', 'rgb', 'cmyk', 'grayscale'),
  textAsCurves: flag, embedFonts: flag, cropMarks: flag, registrationMarks: flag, preserveOverprints: flag,
  bleedMm: { type: 'number', minimum: 0, maximum: 100, multipleOf: 0.01 },
  colorDpi: dpi,
} };
const tool = (name, description, properties, required, readOnly = false) => defineTool(name, description, properties, required, { readOnly });

export const fileTools = [
  tool('coreldraw_save_as', 'Save an explicitly selected document to a NEW absolute .cdr path. Existing files are refused. Verifies source identity, shape count, native association and file signature; parent directory must exist.', {
    document: { type: 'string', minLength: 1, maxLength: 4096 }, path: filePath,
  }, ['document', 'path']),
  tool('coreldraw_import_file', 'Import a local CDR, PDF, SVG, PNG or JPEG onto the selected document active layer. Requires newly created selected shape IDs; silent native import failures return an error.', { path: filePath }, ['path']),
  tool('coreldraw_export_file', 'Export to a new PNG, TIFF, JPEG, PDF, SVG, EPS or DXF path. All formats except PDF export the current page by default and accept scope selection for the active document’s nonempty selection. PNG, TIFF and JPEG accept dpi and pixel size; TIFF and JPEG also take imageColor (rgb, cmyk or grayscale), and PNG and TIFF take transparent. PDF accepts presets, page ranges, color mode, spot handling, bleed, marks and font options in pdf. PDF settings are verified by readback and restored. File structure (and, for raster, pixel size and color channels) is checked before no-overwrite publication. PDF/X conformance, physical separations and DXF/EPS fidelity in other software are not verified.', {
    path: filePath, format: { type: 'string', enum: Object.keys(exportFormats) }, scope: pngSvgScope, ...raster, pdf,
  }, ['path', 'format']),
  tool('coreldraw_preview', 'Export a PNG preview to a new absolute .png path and return it as an MCP image. The current page is used by default. Selection scope requires a nonempty selection in the active document. Parent directory must exist and native raster export support is required.', { path: filePath, scope: pngSvgScope, ...raster }, ['path']),
];

// SDK 23 PDFVBASettings uses native numeric enums and bleed in tens of microns.
// Apply only the values in these recipes, independently of localized preset names.
const pdfPresets = {
  screen: { pdfVersion: 8, ColorMode: 0, OutputSpotColorsAs: 1, EmbedFonts: true },
  'pdfx-1a': { pdfVersion: 4, ColorMode: 1, OutputSpotColorsAs: 0, Overprints: true, EmbedFonts: true },
  'pdfx-4': { pdfVersion: 10, ColorMode: 1, OutputSpotColorsAs: 0, Overprints: true, EmbedFonts: true },
};

function pdfOverrides(options) {
  const values = { ...pdfPresets[options.preset] };
  if (options.scope !== undefined) values.PublishRange = { document: 0, page: 1, selection: 2, range: 3 }[options.scope];
  if (options.pageRange !== undefined) values.PageRange = options.pageRange;
  if (options.colorMode !== undefined) values.ColorMode = { rgb: 0, cmyk: 1, grayscale: 2, native: 3 }[options.colorMode];
  if (options.spotColors !== undefined) values.OutputSpotColorsAs = { preserve: 0, rgb: 1, cmyk: 2, grayscale: 3 }[options.spotColors];
  for (const [argument, setting] of Object.entries({
    textAsCurves: 'TextAsCurves', embedFonts: 'EmbedFonts', cropMarks: 'CropMarks',
    registrationMarks: 'RegistrationMarks', preserveOverprints: 'Overprints',
  })) {
    if (options[argument] !== undefined) values[setting] = options[argument];
  }
  if (options.bleedMm !== undefined) {
    values.Bleed = Math.round(options.bleedMm * 100);
    values.IncludeBleed = options.bleedMm > 0;
  }
  if (options.colorDpi !== undefined) {
    values.ColorResolution = options.colorDpi;
    values.DownsampleColor = true;
  }
  return values;
}

function pdfBody(options) {
  const values = pdfOverrides(options);
  if (!Object.keys(values).length) {
    return `var pdfSettingsApplied = {};
      try { doc.PublishToPDF(__corelOutputPath); }
      catch (error) { throw new Error('PDF export unsupported or failed: ' + String(error.message || error)); }`;
  }
  if ((options.scope === 'range') !== (options.pageRange !== undefined)) throw new Error('PDF pageRange is required for range scope and allowed only with that scope');
  return `
      var pdfSettingsApplied = ${JSON.stringify(values)};
      var settings = doc.PDFSettings;
      if (!settings) throw new Error('Native PDFOptions are unavailable');
      if (pdfSettingsApplied.PublishRange === 2 && !doc.Selection().Shapes.Count) throw new Error('No selected objects to publish');
      if (pdfSettingsApplied.PageRange !== undefined) {
        var pageCount = doc.Pages.Count;
        var ranges = pdfSettingsApplied.PageRange.split(',');
        for (var r = 0; r < ranges.length; r++) {
          var endpoints = ranges[r].split('-'), first = Number(endpoints[0]), last = Number(endpoints[endpoints.length - 1]);
          if (!isFinite(first) || !isFinite(last) || first < 1 || last < first || last > pageCount) {
            throw new Error('PDF page range is reversed or outside the selected document');
          }
        }
      }
      // Compatibility can change other options. Snapshot readable scalar settings
      // and restore in dependency order, with the format restored first.
      var before = {};
      var knownSettings = ['pdfVersion','ColorMode','OutputSpotColorsAs','ColorProfile','UseColorProfile','Overprints','OverprintBlackLimit',
        'PublishRange','PageRange','BitmapCompression','ComplexFillsAsBitmaps','ColorResolution','GrayResolution','MonoResolution',
        'DownsampleColor','DownsampleGray','DownsampleMono','JPEGQualityFactor','JP2QualityFactor','FountainSteps','EmbedBaseFonts',
        'EmbedFonts','SubsetFonts','SubsetPct','ProtectedTextAsCurves','TextAsCurves','TextExportMode','TrueTypeToType1','Bleed',
        'IncludeBleed','CropMarks','RegistrationMarks','DensitometerScales','FileInformation','CompressText','Bookmarks','Hyperlinks',
        'Halftones','Linearize','MaintainOPILinks','Encoding','EPSAs','Startup','Thumbnails','EmbedFilename','EmbedFile',
        'Author','Subject','Keywords','EncryptType','ContentCopyingAllowed','PrintPermissions','EditPermissions'];
      function readSetting(key) { try { return settings[key]; } catch (error) { return undefined; } }
      for (var i = 0; i < knownSettings.length; i++) {
        var key = knownSettings[i], prior = readSetting(key);
        if (typeof prior === 'number' && isFinite(prior) || typeof prior === 'boolean' || typeof prior === 'string') before[key] = prior;
      }
      for (var key in pdfSettingsApplied) {
        if (!Object.prototype.hasOwnProperty.call(before, key)) throw new Error('Native PDF setting unavailable: ' + key);
      }
      try {
        for (var key in pdfSettingsApplied) settings[key] = pdfSettingsApplied[key];
        for (var key in pdfSettingsApplied) {
          if (readSetting(key) !== pdfSettingsApplied[key]) throw new Error('Native PDF setting was not accepted: ' + key);
        }
        doc.PublishToPDF(__corelOutputPath);
      } finally {
        var restoreErrors = [];
        for (var key in before) {
          try {
            if (readSetting(key) !== before[key]) settings[key] = before[key];
          } catch (error) { restoreErrors.push(key); }
        }
        for (var key in before) if (readSetting(key) !== before[key] && restoreErrors.indexOf(key) < 0) restoreErrors.push(key);
        if (restoreErrors.length) throw new Error('PDF settings restoration could not be verified: ' + restoreErrors.join(', '));
      }
  `;
}

const newOutput = (path, extension) => assertNewOutput(path, { extension });

function checkExportPath(path, format) {
  const extension = typeof path === 'string' ? extname(path).slice(1).toLowerCase() : '';
  const allowed = exportFormats[format].extensions;
  if (!allowed.includes(extension)) throw new Error(`Output extension must be ${allowed.map(e => '.' + e).join(' or ')}`);
  return assertNewOutput(path, { extension });
}

export async function buildFileOperation(name, args = {}) {
  if (!fileTools.some(item => item.name === name)) return null;
  if (name === 'coreldraw_save_as') {
    if (typeof args.document !== 'string' || !args.document.trim()) throw new Error('Save requires an explicit document selector');
    await newOutput(args.path, 'cdr');
    return { mutates: true, label: 'Save document as', savePath: args.path, expectedDocument: args.document, body: `
      var sourceDoc = doc;
      var sourceDocument = describeDocument(doc);
      var shapeCountBefore = page.Shapes.Count;
      var previousFullFileName = String(doc.FullFileName || '');
      try {
        var saveOptions = host.CreateStructSaveAsOptions();
        saveOptions.Overwrite = false;
        doc.SaveAs(args.path, saveOptions);
      } catch (error) { throw new Error('SaveAs unsupported or failed: ' + String(error.message || error)); }
      if (doc !== sourceDoc || page.Shapes.Count !== shapeCountBefore) throw new Error('Save not verified: source document or shape count changed');
      return {path: args.path, sourceDocument: sourceDocument, document: describeDocument(doc), fullFileName: String(doc.FullFileName || ''), previousFullFileName: previousFullFileName, shapeCountBefore: shapeCountBefore, shapeCountAfter: page.Shapes.Count};
    ` };
  }
  if (name === 'coreldraw_import_file') {
    if (typeof args.path !== 'string' || !isAbsolute(args.path) || args.path.includes('\0')) throw new Error('Import path must be an absolute local file path');
    if (!/\.(cdr|pdf|svg|png|jpe?g)$/i.test(args.path)) throw new Error('Import supports CDR, PDF, SVG, PNG and JPEG files');
    const info = await lstat(args.path);
    if (!info.isFile() || info.size < 1) throw new Error('Import source must be a nonempty regular file; symbolic links are not accepted');
    await access(args.path, constants.R_OK);
    const importFilter = { '.cdr': 1795, '.pdf': 1333, '.svg': 1345, '.png': 802, '.jpg': 774, '.jpeg': 774 }[extname(args.path).toLowerCase()];
    return { mutates: true, label: 'Import file', body: `
      var beforeIds = {}, beforeCount = page.Shapes.Count;
      for (var i = 1; i <= beforeCount; i++) beforeIds[String(page.Shapes.Item(i).StaticID)] = true;
      try {
        var importOptions = host.CreateStructImportOptions();
        if (!importOptions) throw new Error('CreateStructImportOptions returned no options');
        importOptions.LinkBitmapExternally = false;
        layer.Import(args.path, ${importFilter}, importOptions);
      }
      catch (error) { throw new Error('Layer.Import unsupported or failed: ' + String(error.message || error)); }
      var selected = doc.Selection().Shapes;
      if (!selected || typeof selected.Count !== 'number') throw new Error('Import not verified: imported selection is unavailable');
      var imported = [], importedIds = {};
      for (var j = 1; j <= selected.Count; j++) {
        var importedShape = selected.Item(j), importedId = String(importedShape.StaticID);
        if (beforeIds[importedId] || importedIds[importedId]) throw new Error('Import not verified: selection includes an existing or duplicate object');
        importedIds[importedId] = true; imported.push(describeShape(importedShape));
      }
      var delta = page.Shapes.Count - beforeCount;
      if (!imported.length || delta !== imported.length) throw new Error('Import created no new verified selected objects or object count differs; inspect document before retrying');
      return {path: args.path, importedCount: imported.length, shapeCountBefore: beforeCount, shapeCountAfter: page.Shapes.Count, shapes: imported};
    ` };
  }
  const format = name === 'coreldraw_preview' ? 'png' : args.format;
  if (!Object.hasOwn(exportFormats, format)) throw new Error(`Export format must be one of ${Object.keys(exportFormats).join(', ')}`);
  const definition = exportFormats[format];
  if (!definition.raster && Object.keys(raster).some(key => args[key] !== undefined)) throw new Error('Raster options are supported only for PNG, TIFF and JPEG export');
  if (format === 'png' && args.imageColor !== undefined) throw new Error('imageColor applies to TIFF and JPEG; PNG is always RGB');
  if (format === 'jpeg' && args.transparent !== undefined) throw new Error('JPEG has no transparency');
  if (format !== 'pdf' && args.pdf !== undefined) throw new Error('PDF options are supported only for PDF export');
  if (format === 'pdf' && args.scope !== undefined) throw new Error('Use pdf.scope to set the PDF export scope');
  if (args.scope !== undefined && !pngSvgScope.enum.includes(args.scope)) throw new Error('Export scope must be page or selection');
  await checkExportPath(args.path, format);
  const selection = args.scope === 'selection';
  // SDK cdrExportRange uses 1 for the current page and 2 for the selection.
  const range = selection ? 2 : 1;
  const selectionPreflight = selection ? `
      var activeDocument = host.ActiveDocument;
      if (!activeDocument ||
          String(activeDocument.FullFileName || '') !== String(doc.FullFileName || '') ||
          String(activeDocument.Name || '') !== String(doc.Name || '')) {
        throw new Error('Selection export requires the target to be the active document');
      }
      var nativeSelection = doc.Selection();
      var selectedShapes = nativeSelection && nativeSelection.Shapes;
      var selectionCount = selectedShapes && selectedShapes.Count;
      if (typeof selectionCount !== 'number' || !isFinite(selectionCount) ||
          selectionCount < 0 || Math.floor(selectionCount) !== selectionCount) {
        throw new Error('Native selection is unavailable for export');
      }
      if (!selectionCount) throw new Error('No selected objects to export');
  ` : '';
  // Mac JavaScript's native dispatcher silently ignores calls with omitted
  // object arguments. Use concrete structures for both Export overloads.
  const exportOptions = `
        var exportOptions = host.CreateStructExportOptions();
        var paletteOptions = host.CreateStructPaletteOptions();
        if (!exportOptions || !paletteOptions) throw new Error('Export option structures are unavailable');
        exportOptions.Overwrite = false;
  `;
  const formatName = format.toUpperCase();
  const method = definition.raster ? `
      try {
        ${exportOptions}
        exportOptions.ImageType = ${imageTypes[args.imageColor ?? 'rgb']};
        exportOptions.ResolutionX = args.dpi || 144;
        exportOptions.ResolutionY = args.dpi || 144;
        exportOptions.AntiAliasingType = 1;
        exportOptions.Transparent = args.transparent === true;
        if (args.width !== undefined) exportOptions.SizeX = args.width;
        if (args.height !== undefined) exportOptions.SizeY = args.height;
        doc.Export(__corelOutputPath, ${definition.filter}, ${range}, exportOptions, paletteOptions);
      } catch (error) { throw new Error('${formatName} export unsupported or failed: ' + String(error.message || error)); }
    ` : format === 'pdf' ? pdfBody(args.pdf || {}) : `
      try {
        ${exportOptions}
        doc.Export(__corelOutputPath, ${definition.filter}, ${range}, exportOptions, paletteOptions);
      }
      catch (error) { throw new Error('${formatName} export unsupported or failed: ' + String(error.message || error)); }
    `;
  const preview = name === 'coreldraw_preview';
  const label = `${preview ? 'Preview' : 'Export'} ${selection ? 'selection' : 'current page'}`;
  const metadata = format === 'pdf' ? ', pdfSettingsApplied: pdfSettingsApplied, separationVerified: false'
    : selection ? ", scope: 'selection', selectionCount: selectionCount" : '';
  return { mutates: false, label, exportPath: args.path, format, preview, timeoutSeconds: 90, imageColor: definition.raster && format !== 'png' ? args.imageColor ?? 'rgb' : undefined,
    body: selectionPreflight + method + `\nreturn {exportedPath: __corelOutputPath, document: describeDocument(doc), format: '${format}'${metadata}};` };
}
