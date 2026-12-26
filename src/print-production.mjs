const identifier = { type: 'string', minLength: 1, maxLength: 255, pattern: '^[^\\x00-\\x1f]+$' };
const ids = { type: 'array', items: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, minItems: 1, maxItems: 100, uniqueItems: true };
const tool = (name, description, properties, required = [], readOnly = true) => ({
  name: `coreldraw_${name}`, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: false },
});

export const printProductionTools = [
  tool('list_spot_palettes', 'Read bounded CorelDRAW open color palette identifiers for named native spot colors. Does not open palettes or infer which individual swatches are spot inks.', {}),
  tool('inspect_print_colors', 'Read native model and named spot/tint metadata for solid fills and existing outlines on active-page objects. Nonuniform fills are reported as outside this check.', { ids }, ['ids']),
  tool('apply_spot_color', 'Apply an existing named native spot swatch from a palette identifier to explicit active-page object IDs. Select fill or existing outline. Reads back spot identity and tint; never falls back to an RGB approximation.', {
    ids, paletteIdentifier: identifier, spotName: identifier,
    tint: { type: 'integer', minimum: 0, maximum: 100 },
    target: { type: 'string', enum: ['fill', 'outline'] },
  }, ['ids', 'paletteIdentifier', 'spotName', 'target'], false),
];

const colorMetadata = `
function readPrintValue(object, property) {
  try { return object ? object[property] : null; } catch (error) { return null; }
}
function printString(value) { return typeof value === 'string' && value ? value.slice(0, 255) : null; }
function printColor(color) {
  var model = readPrintValue(color, 'Type'), spot = readPrintValue(color, 'IsSpot');
  if (typeof spot !== 'boolean' && spot !== 0 && spot !== -1 && spot !== 1) return {status:'unknown'};
  var metadata = {status:'available', isSpot:spot !== false && spot !== 0, model:typeof model === 'number' && isFinite(model) ? model : null};
  if (metadata.isSpot) {
    metadata.name = printString(readPrintValue(color, 'SpotColorName'));
    metadata.paletteIdentifier = printString(readPrintValue(color, 'PaletteIdentifier'));
    var tint = readPrintValue(color, 'Tint');
    metadata.tint = typeof tint === 'number' && isFinite(tint) && tint >= 0 && tint <= 100 ? tint : null;
    if (!metadata.name || !metadata.paletteIdentifier || metadata.tint === null) metadata.status = 'unknown';
  }
  return metadata;
}
function exactSpot(metadata, args, tint) {
  return metadata.status === 'available' && metadata.isSpot && metadata.name === args.spotName
    && metadata.paletteIdentifier === args.paletteIdentifier && metadata.tint === tint;
}
`;

const bodies = {
  list_spot_palettes: `
var palettes=host.Palettes,paletteCount=readPrintValue(palettes,'Count'),out=[];
if (typeof paletteCount !== 'number' || !isFinite(paletteCount) || paletteCount < 0 || Math.floor(paletteCount) !== paletteCount) throw new Error('Native palette inventory unavailable');
for (var i=1;i<=Math.min(100,paletteCount);i++) {
  var palette=palettes.Item(i), colorCount=readPrintValue(palette,'ColorCount');
  out.push({name:printString(readPrintValue(palette,'Name')), paletteIdentifier:printString(readPrintValue(palette,'Identifier')),
    colorCount:typeof colorCount === 'number' && isFinite(colorCount) && colorCount >= 0 ? colorCount : null});
}
return {palettes:out,total:paletteCount,truncated:out.length<paletteCount};`,
  inspect_print_colors: `
var objects=[];
for (var i=0;i<args.ids.length;i++) {
  var s=getShape(args.ids[i]), fill=readPrintValue(s,'Fill'), outline=readPrintValue(s,'Outline');
  var fillType=readPrintValue(fill,'Type'), outlineType=readPrintValue(outline,'Type');
  objects.push({shapeId:s.StaticID,
    fill:fillType===1?printColor(readPrintValue(fill,'UniformColor')):{status:fillType===0?'none':fillType==null?'unknown':'nonuniform'},
    outline:outlineType===0?{status:'none'}:printColor(readPrintValue(outline,'Color'))});
}
return {objects:objects};`,
  apply_spot_color: `
var ink=host.CreateRGBColor(0,0,0), tint=args.tint===undefined?100:args.tint;
try { ink.SpotAssignByName(args.paletteIdentifier,args.spotName,tint); }
catch (error) { throw new Error('Named spot color unavailable: '+String(error.message||error)); }
if (!exactSpot(printColor(ink),args,tint)) throw new Error('Native spot color, palette or tint could not be verified');
var targets=[],changed=[];
for (var i=0;i<args.ids.length;i++) {
  var shape=getShape(args.ids[i]), property=args.target==='fill'?readPrintValue(shape,'Fill'):readPrintValue(shape,'Outline');
  if (!property) throw new Error('Native '+args.target+' unavailable on shape '+args.ids[i]);
  if (args.target==='outline' && (typeof readPrintValue(property,'Type')!=='number' || readPrintValue(property,'Type')===0)) {
    throw new Error('An existing outline is required on shape '+args.ids[i]);
  }
  targets.push({id:args.ids[i],property:property});
}
for (var j=0;j<targets.length;j++) {
  var target=targets[j];
  try {
    if (args.target==='fill') target.property.ApplyUniformFill(ink);
    // CorelDRAW 2021 Mac preserves the named ink via Outline.Color.
    else target.property.Color=ink;
    var actual=printColor(readPrintValue(target.property,args.target==='fill'?'UniformColor':'Color'));
    if (!exactSpot(actual,args,tint)) throw new Error('Native spot identity or tint differs after applying');
    changed.push({shapeId:target.id,color:actual});
  } catch (error) {
    throw new Error('Spot '+args.target+' verification failed at shape '+target.id+' after '+changed.length+' verified changes: '+String(error.message||error));
  }
}
return {objects:changed,target:args.target,spotVerified:true};`,
};

export function buildPrintProductionOperation(name) {
  if (!name.startsWith('coreldraw_')) return null;
  const suffix = name.slice('coreldraw_'.length);
  if (!Object.hasOwn(bodies, suffix)) return null;
  return { body: colorMetadata + bodies[suffix], mutates: suffix === 'apply_spot_color', label: `MCP ${suffix.replaceAll('_', ' ')}` };
}
