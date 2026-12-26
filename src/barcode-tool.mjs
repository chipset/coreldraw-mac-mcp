import { defineTool } from './tool-schema.mjs';
import { encodeQR, encodeCode128, encodeEAN13, barcodeRectangles } from './barcode.mjs';

const name = 'coreldraw_create_barcode';
const coordinate = { type: 'number', minimum: -1e6, maximum: 1e6 };
const dimension = { type: 'number', exclusiveMinimum: 0, maximum: 1e6 };
const defaultQuietZone = { qr: 4, code128: 10, ean13: 11 };

export const barcodeTools = [defineTool(name,
  'Create a QR code, Code 128 or EAN-13 barcode as one native filled curve on the target document active layer. x/y are the lower-left corner and width the full width in document units, quiet zone included; linear barcodes also need height. QR uses byte mode (UTF-8, up to 1000 bytes) and picks the smallest version. Code 128 takes printable ASCII. EAN-13 takes 12 digits or 13 with a correct check digit. Optional human-readable text is grouped under linear barcodes. Test-scan before production.', {
    type: { type: 'string', enum: ['qr', 'code128', 'ean13'] },
    data: { type: 'string', minLength: 1, maxLength: 1000 },
    x: coordinate, y: coordinate, width: dimension,
    height: { ...dimension, description: 'Linear barcodes only: total height including any human-readable text.' },
    errorCorrection: { type: 'string', enum: ['L', 'M', 'Q', 'H'], description: 'QR only. Defaults to M.' },
    quietZone: { type: 'integer', minimum: 0, maximum: 20, description: 'Blank margin in modules. Defaults to 4 for QR, 10 for Code 128 and 11 for EAN-13. Scanners need it, so lower it only when the surrounding area is already blank.' },
    color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', description: 'Bar color. Defaults to #000000. Keep strong contrast with the background.' },
    humanReadable: { type: 'boolean', description: 'Linear barcodes only: add the text below the bars.' },
    name: { type: 'string', minLength: 1, maxLength: 255 },
  }, ['type', 'data', 'x', 'y', 'width'])];

// Runs inside CorelDRAW after documentScript has resolved doc, page and layer.
const body = `
var g=args.geometry,m=g.moduleSize,ox=args.x,oy=args.y;
// Mac host methods are not readable as properties, so call them and check the result.
var curve=host.CreateCurve(doc);
if(!curve)throw new Error('Native curve creation is unavailable');
for(var i=0;i<g.rects.length;i++){
  var r=g.rects[i],x0=ox+r[0]*m,y0=oy+r[1]*m,x1=ox+(r[0]+r[2])*m,y1=oy+(r[1]+r[3])*m;
  var sp=curve.CreateSubPath(x0,y0);
  sp.AppendLineSegment(x1,y0,false);sp.AppendLineSegment(x1,y1,false);sp.AppendLineSegment(x0,y1,false);
  sp.Closed=true;
}
var bars=layer.CreateCurve(curve);
if(!bars)throw new Error('Barcode curve creation returned no shape');
bars.Fill.ApplyUniformFill(color(args.color));
bars.Outline.SetNoOutline();
var e=g.darkExtent,tolerance=Math.max(m*0.01,1e-6);
function near(a,b){return typeof a==='number'&&isFinite(a)&&Math.abs(a-b)<=tolerance;}
if(!near(bars.LeftX,ox+e.left*m)||!near(bars.BottomY,oy+e.bottom*m)||!near(bars.SizeWidth,(e.right-e.left)*m)||!near(bars.SizeHeight,(e.top-e.bottom)*m))
  throw new Error('Barcode geometry verification failed');
if(args.name!==undefined)setShapeName(bars,args.name);
var result={type:g.type,symbol:g.symbol,moduleSize:m,widthModules:g.widthModules,rectangleCount:g.rects.length,bars:describeShape(bars)};
if(g.text!==undefined){
  // Size the text from the module size: about seven modules tall, converted to points.
  var mm={1:25.4,3:1,4:10,14:25.4/72}[doc.Unit];
  if(!mm)throw new Error('Human-readable text needs inches, millimeters, centimeters or points');
  var text=layer.CreateArtisticText(ox,oy,g.text);
  if(!text)throw new Error('Barcode text creation returned no shape');
  text.Text.Story.Size=g.textModules*m*mm*72/25.4;
  text.Fill.ApplyUniformFill(color(args.color));
  text.Move(ox+(g.widthModules*m-text.SizeWidth)/2-text.LeftX,oy+(g.textBandModules*m-text.SizeHeight)/2-text.BottomY);
  var range=getShapes([bars.StaticID,text.StaticID]),group=range.Group();
  if(!group)throw new Error('Grouping the barcode and its text returned no group');
  if(args.name!==undefined)setShapeName(group,args.name);
  result.text=describeShape(text);result.group=describeShape(group);
}
return result;`;

export function buildBarcodeOperation(toolName, args) {
  if (toolName !== name) return null;
  const linear = args.type !== 'qr';
  if (linear && args.height === undefined) throw new Error('Linear barcodes need a height');
  if (!linear && args.height !== undefined) throw new Error('QR codes are square; use width only');
  if (linear && args.errorCorrection !== undefined) throw new Error('Error correction applies to QR codes only');
  if (!linear && args.humanReadable !== undefined) throw new Error('Human-readable text applies to linear barcodes only');
  const symbol = args.type === 'qr' ? encodeQR(args.data, args.errorCorrection ?? 'M')
    : args.type === 'code128' ? encodeCode128(args.data) : encodeEAN13(args.data);
  const quietZone = args.quietZone ?? defaultQuietZone[args.type];
  const widthModules = (symbol.type === 'qr' ? symbol.size : symbol.modules) + 2 * quietZone;
  const moduleSize = args.width / widthModules;
  let geometry;
  if (!linear) {
    geometry = barcodeRectangles(symbol, { quietZone });
  } else {
    // EAN-13 guard bars drop five modules below the others when the text is shown.
    const textModules = args.humanReadable ? 7 : 0;
    const textBandModules = args.humanReadable ? 9 : 0;
    const guardExtensionModules = args.humanReadable && symbol.type === 'ean13' ? 5 : 0;
    const barHeightModules = args.height / moduleSize - textBandModules;
    if (barHeightModules < 10) throw new Error('Barcode height is too small for its width; make it taller or narrower');
    geometry = barcodeRectangles(symbol, { quietZone, barHeightModules, guardExtensionModules });
    // Shift the bars up so the text band sits underneath them.
    geometry.rects = geometry.rects.map(rect => ({ ...rect, y: rect.y + textBandModules - guardExtensionModules }));
    geometry = { ...geometry, text: args.humanReadable ? symbol.text : undefined, textModules, textBandModules };
  }
  if (moduleSize * 2 < 1e-9 || !Number.isFinite(moduleSize)) throw new Error('Barcode width is too small');
  if (geometry.rects.length > 10000) throw new Error('Barcode needs more than 10000 rectangles; shorten the data');
  const darkExtent = {
    left: Math.min(...geometry.rects.map(r => r.x)), bottom: Math.min(...geometry.rects.map(r => r.y)),
    right: Math.max(...geometry.rects.map(r => r.x + r.width)), top: Math.max(...geometry.rects.map(r => r.y + r.height)),
  };
  return {
    mutates: true, label: 'MCP barcode', body, timeoutSeconds: 90,
    args: {
      ...args, color: args.color ?? '#000000',
      geometry: {
        type: symbol.type, moduleSize, widthModules, darkExtent, text: geometry.text,
        symbol: symbol.type === 'qr' ? { version: symbol.version, errorCorrection: symbol.errorCorrection, mask: symbol.mask } : { text: symbol.text },
        textModules: geometry.textModules, textBandModules: geometry.textBandModules,
        rects: geometry.rects.map(r => [r.x, r.y, r.width, r.height]),
      },
    },
  };
}
