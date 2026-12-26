const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const number = (minimum, maximum) => ({ type: 'number', minimum, maximum });
const boolean = { type: 'boolean' };
const id = integer(1, Number.MAX_SAFE_INTEGER);
const rgb = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' };
const angle = number(-360, 360);
const frame = { frameId: id };
const gradientTypes = ['linear', 'radial', 'conical', 'square'];

const tool = (suffix, description, properties, required, readOnly = false) => ({
  name: `coreldraw_${suffix}`,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: false },
});

export const advancedStyleTools = [
  tool('set_fountain_fill', 'Set and read back a native linear, radial, conical or square RGB fountain fill on one shape. Stop positions are increasing integer percentages including 0 and 100. Angle is in degrees and applies to linear, conical and square fills.', {
    id, type: { type: 'string', enum: gradientTypes }, angle,
    stops: { type: 'array', minItems: 2, maxItems: 32, items: {
      type: 'object', properties: { position: integer(0, 100), color: rgb }, required: ['position', 'color'], additionalProperties: false,
    } },
  }, ['id', 'type', 'stops']),
  tool('create_drop_shadow', 'Create and verify an editable flat drop shadow on one shape. Offsets use document units. Defaults to black, 50 percent opacity and 15 percent feathering.', {
    id, color: rgb, opacity: integer(1, 100), feather: integer(0, 100),
    offsetX: number(-1000000, 1000000), offsetY: number(-1000000, 1000000),
  }, ['id', 'offsetX', 'offsetY']),
  tool('inspect_powerclip', 'Read the direct contents of a frame on the active page or inside a group. Returns bounded child IDs, types, bounds, and a next offset if paginated.', {
    ...frame, offset: integer(0, 1000000), limit: integer(1, 200),
  }, ['frameId'], true),
  tool('add_to_powerclip', 'Move explicit top-level shapes into a separate top-level PowerClip frame on the active page. Retains existing contents and defaults to preserving item positions. Verifies frame membership.', {
    ...frame, ids: { type: 'array', minItems: 1, maxItems: 100, uniqueItems: true, items: id }, center: boolean,
  }, ['frameId', 'ids']),
  tool('extract_powerclip', 'Extract all direct contents of one explicit top-level PowerClip frame onto the active page, keeping the frame. Verifies returned shape IDs and that the frame is empty. Selects only the specified frame before extraction.', frame, ['frameId']),
];

// Native proxy methods can be callable while typeof reports "undefined".
// Read the resulting native properties and collections to detect ignored writes.
const snapshots = `
function countOf(collection, label, max) {
  var count = collection ? collection.Count : null;
  if (typeof count !== 'number' || count < 0 || count > max || count !== Math.floor(count))
    throw new Error(label + ' is unavailable or exceeds ' + max);
  return count;
}
function coordinate(value) { return typeof value === 'number' && isFinite(value) ? value : null; }
function sameNumber(actual, expected) {
  return coordinate(actual) !== null && coordinate(expected) !== null && Math.abs(actual - expected) <= 0.0001;
}
function shapeId(shape) {
  var id = shape ? shape.StaticID : null;
  if (typeof id !== 'number' || id < 1 || id > 9007199254740991 || id !== Math.floor(id))
    throw new Error('Native shape ID is unavailable');
  return id;
}
function boundsOf(shape) {
  return { x: coordinate(shape.LeftX), y: coordinate(shape.BottomY),
    width: coordinate(shape.SizeWidth), height: coordinate(shape.SizeHeight) };
}`;

const styling = `
function sameAngle(actual, expected) {
  return coordinate(actual) !== null && Math.abs(((actual - expected) % 360 + 540) % 360 - 180) <= 0.0001;
}
function hexOf(value) {
  var hex = value ? value.HexValue : null;
  if (typeof hex !== 'string' || !/^(?:#|0x)?[0-9a-f]{6}$/i.test(hex))
    throw new Error('Native RGB readback is unavailable');
  return '#' + hex.replace(/^(#|0x)/i, '').toUpperCase();
}
function requireNewEffect(shape, before, effect, label) {
  if (!effect || countOf(shape.Effects, 'Shape effects', 1000) !== before + 1)
    throw new Error(label + ' creation could not be verified');
}`;

const powerClip = `
function contentsOf(shape) {
  var clip = shape.PowerClip;
  if (!clip) return null;
  var shapes = clip.Shapes;
  if (!shapes) throw new Error('Native PowerClip contents are unavailable');
  return shapes;
}
function indexShapes(shapes, label, max) {
  var byId = Object.create(null), ids = [], count = countOf(shapes, label, max);
  for (var i = 1; i <= count; i++) {
    var shape = shapes.Item(i), id = shapeId(shape);
    if (byId[id]) throw new Error('Duplicate native shape ID in ' + label);
    byId[id] = shape;
    ids.push(id);
  }
  return { byId: byId, ids: ids };
}
function clipMembers(frame) {
  var contents = contentsOf(frame);
  return contents ? indexShapes(contents, 'PowerClip contents', 200) : { byId: Object.create(null), ids: [] };
}
function exactMembers(actual, expected, label) {
  if (actual.ids.length !== expected.length || expected.some(function(id){return !actual.byId[id];}))
    throw new Error(label + ' membership could not be verified');
}
function pageShapes() { return indexShapes(page.Shapes, 'Active-page objects', 10000); }
function requireRoot(index, id) {
  var shape = index.byId[id];
  if (!shape) throw new Error('Shape ' + id + ' is not a top-level object on the active page');
  return shape;
}`;

const definitions = {
  set_fountain_fill: [true, 'Set fountain fill', styling + `
var shape = getShape(args.id), fill = shape.Fill;
if (!fill) throw new Error('Native shape fill is unavailable');
var types = { linear: 1, radial: 2, conical: 3, square: 4 }, kind = types[args.type];
var stops = args.stops, last = stops.length - 1, angle = args.angle === undefined ? 0 : args.angle;
var colors = stops.map(function(stop) { return color(stop.color); });
fill.ApplyFountainFill(colors[0], colors[last], kind, angle);
var fountain = shape.Fill.Fountain;
if (!fountain || Number(fountain.Type) !== kind || !fountain.Colors)
  throw new Error('Native fountain fill type or color collection could not be verified');
for (var i = 1; i < last; i++) fountain.Colors.Add(colors[i], stops[i].position);
fountain = shape.Fill.Fountain;
var points = fountain.Colors;
if (Number(fountain.Type) !== kind || (kind !== 2 && !sameAngle(fountain.Angle, angle)) ||
    countOf(points, 'Fountain stops', 32) !== stops.length)
  throw new Error('Fountain fill settings could not be verified');
// CorelDRAW 2021 Mac counts both endpoints and indexes this collection at zero.
var found = [];
for (var i = 0; i <= last; i++) {
  var point = points.Item(i);
  if (!point) throw new Error('Native fountain stop is unavailable');
  found.push({ position: Number(point.Position), color: hexOf(point.Color) });
}
for (var i = 0; i <= last; i++) {
  if (found[i].position !== stops[i].position || found[i].color !== hexOf(colors[i]))
    throw new Error('Fountain stop ' + stops[i].position + '% could not be verified');
}
return { shapeId: shapeId(shape), type: args.type, angle: kind === 2 ? null : fountain.Angle, stops: found };
`],
  create_drop_shadow: [true, 'Create drop shadow', styling + `
var shape = getShape(args.id), before = countOf(shape.Effects, 'Shape effects', 1000);
var opacity = args.opacity === undefined ? 50 : args.opacity;
var feather = args.feather === undefined ? 15 : args.feather;
var shadowColor = color(args.color || '#000000');
var effect = shape.CreateDropShadow(0, opacity, feather, args.offsetX, args.offsetY, shadowColor);
requireNewEffect(shape, before, effect, 'Drop shadow');
var shadow = effect.DropShadow;
if (!shadow || Number(shadow.Type) !== 0 || !sameNumber(shadow.Opacity, opacity) ||
    !sameNumber(shadow.Feather, feather) || !sameNumber(shadow.OffsetX, args.offsetX) ||
    !sameNumber(shadow.OffsetY, args.offsetY) || hexOf(shadow.Color) !== hexOf(shadowColor))
  throw new Error('Drop shadow settings could not be verified');
return { shapeId: shapeId(shape), opacity: shadow.Opacity, feather: shadow.Feather,
  offsetX: shadow.OffsetX, offsetY: shadow.OffsetY, color: hexOf(shadow.Color) };
`],
  inspect_powerclip: [false, 'Inspect PowerClip', powerClip + `
var frame = getShape(args.frameId), contents = contentsOf(frame), ids = [];
var total = contents ? countOf(contents, 'PowerClip contents', 100000) : 0;
var offset = args.offset || 0, end = Math.min(total, offset + (args.limit || 100));
for (var i = offset + 1; i <= end; i++) {
  var shape = contents.Item(i);
  ids.push({ shapeId: shapeId(shape), type: coordinate(shape.Type), bounds: boundsOf(shape) });
}
return { frameId: shapeId(frame), hasPowerClip: !!contents, total: total, contents: ids, nextOffset: end < total ? end : null };
`],
  add_to_powerclip: [true, 'Add PowerClip contents', powerClip + `
var original = pageShapes(), frame = requireRoot(original, args.frameId);
var sources = args.ids.map(function(id) { return requireRoot(original, id); });
var centered = args.center === true, previousBounds = centered ? null : sources.map(boundsOf);
if (previousBounds && previousBounds.some(function(box) {
      return box.x === null || box.y === null || box.width === null || box.height === null;
    })) throw new Error('PowerClip positioning requires measurable source bounds');
var existing = clipMembers(frame);
if (args.ids.some(function(id) { return !!existing.byId[id]; }))
  throw new Error('An explicitly selected object already belongs to this PowerClip');
var expected = existing.ids.concat(args.ids);
if (expected.length > 200) throw new Error('PowerClip edit exceeds the 200-content limit');
for (var i = 0; i < sources.length; i++)
  sources[i].AddToPowerClip(frame, centered ? -1 : 0);
var clipped = clipMembers(frame);
exactMembers(clipped, expected, 'New PowerClip');
var after = pageShapes();
exactMembers(after, original.ids.filter(function(id) { return args.ids.indexOf(id) === -1; }), 'Active page');
if (previousBounds) {
  for (var i = 0; i < args.ids.length; i++) {
    var previous = previousBounds[i], current = boundsOf(clipped.byId[args.ids[i]]);
    if (!sameNumber(current.x, previous.x) || !sameNumber(current.y, previous.y) ||
        !sameNumber(current.width, previous.width) || !sameNumber(current.height, previous.height))
      throw new Error('Original PowerClip source bounds could not be verified for shape ' + args.ids[i]);
  }
}
return { frameId: args.frameId, movedIds: args.ids, contentsCount: expected.length };
`],
  extract_powerclip: [true, 'Extract PowerClip contents', powerClip + `
var original = pageShapes(), frame = requireRoot(original, args.frameId);
var clip = frame.PowerClip, expected = clipMembers(frame).ids;
if (!expected.length) return { frameId: args.frameId, extractedIds: [] };
frame.CreateSelection();
exactMembers(indexShapes(doc.Selection().Shapes, 'Selection', 1), [args.frameId], 'Frame selection');
var extracted = indexShapes(clip.ExtractShapes(), 'Extracted shapes', 200);
exactMembers(extracted, expected, 'Extracted PowerClip');
exactMembers(clipMembers(frame), [], 'Remaining PowerClip');
exactMembers(pageShapes(), original.ids.concat(expected), 'Active page');
return { frameId: args.frameId, extractedIds: extracted.ids };
`],
};

export function buildAdvancedStyleOperation(name, args) {
  if (!name.startsWith('coreldraw_')) return null;
  const suffix = name.slice('coreldraw_'.length);
  if (!Object.hasOwn(definitions, suffix)) return null;
  if (suffix === 'set_fountain_fill') {
    const { stops } = args;
    if (stops[0].position !== 0 || stops.at(-1).position !== 100 ||
        stops.some((stop, i) => i > 0 && stop.position <= stops[i - 1].position)) {
      throw new Error('Fountain stops must increase from 0 to 100 without duplicates');
    }
    if (args.type === 'radial' && args.angle !== undefined && args.angle !== 0) {
      throw new Error('Radial fountain fills do not support a nonzero angle');
    }
  }
  if (suffix === 'add_to_powerclip' && args.ids.includes(args.frameId)) {
    throw new Error('A PowerClip cannot contain its own frame');
  }
  const [mutates, label, body] = definitions[suffix];
  return { mutates, label, body: snapshots + body };
}
