import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { defineTool } from './tool-schema.mjs';
import { documentProperty } from './document.mjs';
import { buildFileOperation } from './files.mjs';

// Print-and-cut RIPs (Roland VersaWorks, Summa GoSign, Mimaki RasterLink and others)
// find cut lines by a spot color name in the PDF, usually "CutContour".

const markName = 'coreldraw_mark_cut_contour';
const exportName = 'coreldraw_export_cut_contour_pdf';
const id = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const spotName = { type: 'string', minLength: 1, maxLength: 63, pattern: '^[A-Za-z0-9][A-Za-z0-9 _.-]*$',
  description: 'Spot color name the RIP looks for. Defaults to CutContour (Roland, Summa, Mimaki). Roland uses PerfCutContour for perforated cuts.' };

export const cutContourTools = [
  defineTool(markName, 'Turn cut lines into RIP cut paths: give them a hairline outline in a named spot color (CutContour by default), set the outline to overprint and remove the fill. Pick the lines by shape IDs or by a cut layer on the active page. The spot color comes from a small palette this server writes and opens in CorelDRAW. Each line is read back to confirm the spot color. Does not export; use coreldraw_export_cut_contour_pdf next.', {
    document: documentProperty,
    ids: { type: 'array', items: id, minItems: 1, maxItems: 1000, uniqueItems: true },
    cutLayer: { type: 'string', minLength: 1, maxLength: 255, description: 'Every shape on this layer of the active page (groups are opened).' },
    spotName,
    previewColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', description: 'How the spot color looks on screen. Defaults to magenta #FF00FF.' },
    widthMm: { type: 'number', minimum: 0.01, maximum: 2, description: 'Outline width. Defaults to 0.1 mm.' },
    keepFill: { type: 'boolean', description: 'Keep existing fills. By default fills are removed so only the line is cut.' },
  }, ['document'], { destructive: false }),
  defineTool(exportName, 'Export a NEW PDF for a print-and-cut RIP with spot colors kept as spot colors and overprints preserved, then check that the file really contains the cut spot color (CutContour by default). Run coreldraw_mark_cut_contour first. Exports the current page unless pageRange is given.', {
    document: documentProperty,
    path: { type: 'string', minLength: 1, maxLength: 4096, description: 'New absolute .pdf path.' },
    spotName,
    pageRange: { type: 'string', minLength: 1, maxLength: 500, pattern: '^[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*$' },
    colorMode: { type: 'string', enum: ['cmyk', 'rgb', 'native'], description: 'Color of the printed artwork. Defaults to cmyk.' },
    bleedMm: { type: 'number', minimum: 0, maximum: 100, multipleOf: 0.01 },
  }, ['document', 'path']),
];

const dataDir = () => process.env.CORELDRAW_DATA_DIR || join(homedir(), 'Library/Application Support/coreldraw-mcp');

function hexToCmyk(hex) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const k = 1 - Math.max(r, g, b);
  if (k >= 1) return [0, 0, 0, 1];
  return [(1 - r - k) / (1 - k), (1 - g - k) / (1 - k), (1 - b - k) / (1 - k), k].map(v => Math.round(v * 1000) / 1000);
}

// A CorelDRAW XML palette with one spot color. Spot inks are declared as named
// color spaces; the swatch then refers to that color space at full tint.
export function spotPaletteXml(name, previewColor) {
  const guid = createHash('sha256').update(`coreldraw-mcp spot ${name}`).digest('hex');
  const uuid = `${guid.slice(0, 8)}-${guid.slice(8, 12)}-${guid.slice(12, 16)}-${guid.slice(16, 20)}-${guid.slice(20, 32)}`;
  const cmyk = hexToCmyk(previewColor).join(',');
  return `<?xml version="1.0"?>
<palette guid="${uuid}" name="MCP ${name}">
<colorspaces>
<cs name="${name}" fixedID="0"><color cs="CMYK" tints="${cmyk}"/></cs>
</colorspaces>
<colors><page>
<color cs="${name}" tints="1" name="${name}"/>
</page></colors>
</palette>
`;
}

export async function writeSpotPalette(name, previewColor) {
  const dir = join(dataDir(), 'palettes');
  const path = join(dir, `MCP ${name}.xml`);
  const xml = spotPaletteXml(name, previewColor);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let current = null;
  try { current = await readFile(path, 'utf8'); } catch {}
  if (current !== xml) {
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, xml, { mode: 0o600 });
    await rename(temporary, path);
  }
  return path;
}

const markBody = `
function value(read){try{var v=read();return v===undefined?null:v;}catch(e){return null;}}
var mm=host.ConvertUnits(1,3,doc.Unit);
if(!(mm>0))throw new Error('CorelDRAW could not convert millimeters to document units');
var palettes=host.Palettes,palette=null;
for(var i=1;i<=palettes.Count;i++){var p=palettes.Item(i);if(String(value(function(){return p.FileName;})||'')===args.palettePath)palette=p;}
if(!palette){
  try{palette=palettes.Open(args.palettePath);}catch(e){throw new Error('CorelDRAW could not open the generated spot palette: '+String(e.message||e));}
}
if(!palette)throw new Error('CorelDRAW did not open the generated spot palette '+args.palettePath);
var identifier=String(palette.Identifier||'');
var ink=host.CreateRGBColor(0,0,0);
try{ink.SpotAssignByName(identifier,args.spotName,100);}
catch(e){throw new Error('CorelDRAW did not accept the '+args.spotName+' spot color: '+String(e.message||e));}
function isInk(c){return !!c&&!!value(function(){return c.IsSpot;})&&String(value(function(){return c.SpotColorName;})||'')===args.spotName;}
if(!isInk(ink))throw new Error('CorelDRAW did not create a '+args.spotName+' spot color from the generated palette');
var targets=[];
function collect(shapes,depth){
  if(depth>30)throw new Error('Shape nesting exceeds safety bound');
  for(var j=1;j<=shapes.Count;j++){
    var s=shapes.Item(j);
    if(s.Type===7&&s.Shapes)collect(s.Shapes,depth+1);
    else targets.push(s);
    if(targets.length>1000)throw new Error('More than 1000 cut shapes');
  }
}
if(args.ids){for(var k=0;k<args.ids.length;k++){var t=getShape(args.ids[k]);if(t.Type===7&&t.Shapes)collect(t.Shapes,1);else targets.push(t);}}
else{
  var layers=page.Layers,match=null;
  for(var l=1;l<=layers.Count;l++){var candidate=layers.Item(l);if(String(candidate.Name).toLowerCase()===args.cutLayer.toLowerCase()){if(match)throw new Error('Cut layer name is ambiguous');match=candidate;}}
  if(!match)throw new Error('No layer named '+args.cutLayer+' on the active page');
  collect(match.Shapes,0);
}
if(!targets.length)throw new Error('No cut shapes were found');
// Check every target before changing any, so a refusal leaves the drawing as it was.
for(var v=0;v<targets.length;v++)if(targets[v].Type===5||targets[v].Type===6)throw new Error('Shape '+targets[v].StaticID+' is a bitmap or text; cut lines must be curves or simple shapes. Nothing was changed.');
var width=args.widthMm*mm,marked=[],failed=[];
for(var n=0;n<targets.length;n++){
  var shape=targets[n];
  if(!args.keepFill)shape.Fill.ApplyNoFill();
  if(shape.Outline.Type===0)shape.Outline.Style=host.OutlineStyles.Item(0);
  shape.Outline.Width=width;
  shape.Outline.Color=ink;
  var overprint=value(function(){shape.OverprintOutline=true;return shape.OverprintOutline;});
  var ok=isInk(value(function(){return shape.Outline.Color;}))&&Math.abs(shape.Outline.Width-width)<=width/100+1e-9;
  if(!ok)failed.push(shape.StaticID);
  marked.push({shapeId:shape.StaticID,overprint:overprint===true});
}
if(failed.length)throw new Error('Shapes '+JSON.stringify(failed)+' did not take the '+args.spotName+' outline');
return {document:describeDocument(doc),spotName:args.spotName,paletteIdentifier:identifier,palettePath:args.palettePath,
  widthMm:args.widthMm,shapes:marked,count:marked.length,overprintAll:marked.every(function(m){return m.overprint;})};`;

// PDF names escape characters outside the regular set as #xx.
export function pdfName(name) {
  return '/' + [...Buffer.from(name, 'utf8')].map(byte => {
    const c = String.fromCharCode(byte);
    return byte > 0x20 && byte < 0x7f && !'#()<>[]{}/%'.includes(c) ? c : '#' + byte.toString(16).padStart(2, '0');
  }).join('');
}

// Finds a Separation color space with the spot name, in plain objects and in
// Flate-compressed object streams, where PDF 1.5+ writers often keep resources.
export function pdfHasSeparation(bytes, name) {
  const wanted = pdfName(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`/Separation\\s*${wanted}(?![A-Za-z0-9#_.-])`);
  if (pattern.test(bytes.toString('latin1'))) return true;
  const text = bytes.toString('latin1');
  const streams = /stream\r?\n/g;
  let match, checked = 0;
  while ((match = streams.exec(text)) && checked < 20000) {
    const start = match.index + match[0].length, end = text.indexOf('endstream', start);
    if (end < 0) break;
    checked++;
    try {
      if (pattern.test(inflateSync(bytes.subarray(start, end)).toString('latin1'))) return true;
    } catch {}
    streams.lastIndex = end;
  }
  return false;
}

async function confirmSpot(result, name) {
  const file = await open(result.path, 'r');
  try {
    const { size } = await file.stat();
    if (size > 512 * 1024 * 1024) return { ...result, spotColor: { name, found: null, note: 'PDF is too large to check' } };
    const found = pdfHasSeparation(await file.readFile(), name);
    if (!found) throw new Error(`The PDF was written to ${result.path} but has no ${name} spot color. Mark the cut lines with coreldraw_mark_cut_contour on the exported page, then export to a new path.`);
    return { ...result, spotColor: { name, found: true } };
  } finally { await file.close(); }
}

export async function buildCutContourOperation(name, args) {
  if (name === markName) {
    if ((args.ids === undefined) === (args.cutLayer === undefined)) throw new Error('Give exactly one of ids or cutLayer');
    const spot = args.spotName ?? 'CutContour', previewColor = args.previewColor ?? '#FF00FF';
    const palettePath = await writeSpotPalette(spot, previewColor);
    return { mutates: true, label: 'MCP cut contour', timeoutSeconds: 90, body: markBody,
      args: { ...args, spotName: spot, widthMm: args.widthMm ?? 0.1, palettePath } };
  }
  if (name !== exportName) return null;
  const spot = args.spotName ?? 'CutContour';
  const pdf = { colorMode: args.colorMode ?? 'cmyk', spotColors: 'preserve', preserveOverprints: true,
    ...(args.pageRange ? { scope: 'range', pageRange: args.pageRange } : { scope: 'page' }),
    ...(args.bleedMm !== undefined ? { bleedMm: args.bleedMm } : {}) };
  const operation = await buildFileOperation('coreldraw_export_file', { document: args.document, path: args.path, format: 'pdf', pdf });
  return { ...operation, args: { document: args.document, path: args.path, format: 'pdf', pdf }, label: 'Export cut contour PDF',
    finish: result => confirmSpot(result, spot) };
}
