import { documentProperty } from './document.mjs';

const name = 'coreldraw_create_gang_sheet';
const size = { type: 'number', exclusiveMinimum: 0, maximum: 10000 };
const spacing = { type: 'number', minimum: 0, maximum: 1000 };
const shapeId = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

export const gangSheetTools = [{
  name,
  description: 'Pack copies of mixed-size patches from the selected document’s active page onto an appended page without rotating or resizing them. Each patch uses one or more top-level object IDs and a quantity. Copies retain source layer visibility, print settings, and relative alignment. Uses height-sorted shelf packing with margins and gaps in millimeters. Refuses an unfitted layout before adding a page.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    required: ['document', 'sheetWidthMm', 'sheetHeightMm', 'items'],
    properties: {
      document: documentProperty, sheetWidthMm: size, sheetHeightMm: size,
      marginMm: { ...spacing, description: 'Margin on each side in millimeters. Defaults to 5.' },
      gapMm: { ...spacing, description: 'Minimum horizontal and vertical clearance in millimeters. Defaults to 3.' },
      pageName: { type: 'string', minLength: 1, maxLength: 255, description: 'Destination page name. Defaults to Gang Sheet.' },
      items: { type: 'array', minItems: 1, maxItems: 100, items: {
        type: 'object', additionalProperties: false, required: ['ids', 'quantity'],
        properties: {
          ids: { type: 'array', minItems: 1, maxItems: 50, uniqueItems: true, items: shapeId,
            description: 'Top-level object or group IDs that form one patch, including any separate cut contour.' },
          quantity: { type: 'integer', minimum: 1, maximum: 250 },
        },
      } },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
}];

// Runs inside CorelDRAW. Use the same physical unit conversions and native
// copy/placement readback as the Graphtec page builder.
function createGangSheet(doc, args) {
  function fail(message) { throw new Error(message); }
  function numeric(value) { return typeof value === 'number' && isFinite(value); }
  function finite(value, label) {
    if (!numeric(value) || Math.abs(value) > 1e8) fail(label + ' is unavailable or exceeds the geometry limit');
    return value;
  }
  function count(collection, max, label) {
    var n = collection && collection.Count;
    if (!numeric(n) || n < 0 || Math.floor(n) !== n || n > max) fail(label + ' is unavailable or exceeds ' + max);
    return n;
  }
  function id(shape) {
    var value = shape && shape.StaticID;
    if (!numeric(value) || value < 1 || Math.floor(value) !== value || value > 9007199254740991) fail('Native object ID is unavailable');
    return value;
  }
  function flag(layer, property) {
    var value = layer[property];
    if (value === true || value === 1 || value === -1) return true;
    if (value === false || value === 0) return false;
    fail('Layer ' + property + ' flag unavailable');
  }
  function optionalTrue(object, property) {
    var value;
    try { value = object[property]; } catch (_) { return false; }
    return value === true || value === 1 || value === -1;
  }
  function geometry(shape) {
    var x = finite(shape.LeftX, 'Left bound'), y = finite(shape.BottomY, 'Bottom bound');
    var w = finite(shape.SizeWidth, 'Width'), h = finite(shape.SizeHeight, 'Height');
    if (w < 0 || h < 0) fail('Native object has invalid dimensions');
    return { x: x, y: y, w: w, h: h };
  }
  function paintBounds(shape, box) {
    // GetBoundingBox(true) includes outlines where supported by the JS host.
    // Corel proxies can throw or omit this by-reference result on Mac.
    var measured;
    try { measured = shape.GetBoundingBox(true); } catch (_) { return null; }
    if (!measured || ![measured.x, measured.y, measured.Width, measured.Height].every(numeric)) return null;
    var b = { x: measured.x, y: measured.y, w: measured.Width, h: measured.Height };
    if (b.w < 0 || b.h < 0 || b.x > box.x + tolerance || b.y > box.y + tolerance ||
        b.x + b.w < box.x + box.w - tolerance || b.y + b.h < box.y + box.h - tolerance) return null;
    for (var axis in b) finite(b[axis], 'Outline bounds');
    return b;
  }
  function union(a, b) {
    if (!a) return b;
    var x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x: x, y: y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
  }
  function close(a, b) { return numeric(a) && Math.abs(a - b) <= tolerance; }
  function verifyBox(actual, expected, dx, dy, message) {
    if (!close(actual.x, expected.x + dx) || !close(actual.y, expected.y + dy) ||
        !close(actual.w, expected.w) || !close(actual.h, expected.h)) fail(message);
  }
  function groupCost(root) {
    var total = 0;
    function descend(shape, depth) {
      if (depth > 30 || ++total > 10000) fail('Source group traversal exceeds the gang-sheet safety bound');
      if (shape.Type === 7) {
        var children = shape.Shapes, n = count(children, 10000, 'Group child count');
        for (var i = 1; i <= n; i++) descend(children.Item(i), depth + 1);
      }
    }
    descend(root, 0);
    return total;
  }

  var unit = doc.Unit, mm = { 1: 25.4, 3: 1, 4: 10, 14: 25.4 / 72 }[unit];
  if (!mm) fail('Unsupported document physical unit');
  var tolerance = 0.01 / mm, fitEpsilon = 1e-7;
  var margin = args.marginMm === undefined ? 5 : args.marginMm;
  var gap = args.gapMm === undefined ? 3 : args.gapMm;
  var width = args.sheetWidthMm, height = args.sheetHeightMm;
  if (width <= 2 * margin || height <= 2 * margin) fail('Sheet has no usable area after margins');

  var sourcePage = doc.ActivePage, before = count(doc.Pages, 9999, 'Page count');
  var sourceIndex = sourcePage && sourcePage.Index;
  if (!numeric(sourceIndex) || Math.floor(sourceIndex) !== sourceIndex || sourceIndex < 1 || sourceIndex > before) {
    fail('Source page identity is unavailable');
  }
  var master;
  try { master = doc.MasterPage; } catch (_) { /* Some native hosts do not expose the master page. */ }
  if (master && master.Layers) {
    var masterCount = count(master.Layers, 1000, 'Master layer count');
    for (var mi = 1; mi <= masterCount; mi++) {
      var masterLayer = master.Layers.Item(mi);
      if (!optionalTrue(masterLayer, 'IsSpecialLayer') && optionalTrue(masterLayer, 'Printable') &&
          count(masterLayer.Shapes, 10000, 'Master layer root count')) fail('Printable master-page artwork can overlap the gang sheet');
    }
  }
  var wantedIds = Object.create(null), sourceIds = Object.create(null), sources = Object.create(null), layers = [];
  var partCount = 0, copyCount = 0, geometryCount = 0, outlineCount = 0;
  for (var i = 0; i < args.items.length; i++) {
    var item = args.items[i], local = Object.create(null);
    partCount += item.quantity * item.ids.length;
    copyCount += item.quantity;
    if (copyCount > 250 || partCount > 500) fail('Gang sheet exceeds 250 patches or 500 root copies');
    for (var j = 0; j < item.ids.length; j++) {
      var wantedId = item.ids[j];
      if (local[wantedId]) fail('Repeated object ID in patch ' + (i + 1));
      local[wantedId] = true;
      wantedIds[wantedId] = true;
    }
  }
  var layerCount = count(sourcePage.Layers, 1000, 'Source layer count'), roots = 0;
  for (var li = 1; li <= layerCount; li++) {
    var layer = sourcePage.Layers.Item(li), shapes = layer.Shapes, shapeCount = count(shapes, 10000, 'Layer root count');
    roots += shapeCount;
    if (roots > 10000) fail('Source page exceeds 10000 root objects');
    var entry = null;
    for (var si = 1; si <= shapeCount; si++) {
      var shape = shapes.Item(si), staticId = id(shape);
      if (sourceIds[staticId]) fail('Ambiguous source object ID ' + staticId);
      sourceIds[staticId] = true;
      if (!wantedIds[staticId]) continue;
      if (!entry) {
        if (optionalTrue(layer, 'Master') || optionalTrue(layer, 'IsSpecialLayer')) fail('Master or special layer artwork cannot be packed');
        var layerName = String(layer.Name || '');
        if (!layerName.length || layerName.length > 255) fail('Source layer name is unavailable or too long');
        entry = { index: li, sourceName: layerName, printable: flag(layer, 'Printable'),
          visible: flag(layer, 'Visible'), editable: flag(layer, 'Editable') };
        layers.push(entry);
      }
      var box = geometry(shape), painted = paintBounds(shape, box);
      if (painted) outlineCount++; else geometryCount++;
      sources[staticId] = { shape: shape, id: staticId, layer: entry, index: si, box: box, painted: painted, cost: groupCost(shape) };
    }
  }

  var expandedCount = 0;
  var designs = args.items.map(function(item, index) {
    var bounds = null;
    var parts = item.ids.map(function(staticId) {
      var found = sources[staticId];
      if (!found) fail('Top-level object ' + staticId + ' was not found on the active source page');
      expandedCount += found.cost * item.quantity;
      if (expandedCount > 10000) fail('Gang sheet exceeds 10000 copied objects including group descendants');
      bounds = union(bounds, found.painted || found.box);
      return found;
    });
    if (!(bounds.w > 0 && bounds.h > 0)) fail('Patch ' + (index + 1) + ' must have positive width and height');
    // Copy native layers and their objects back-to-front, as each copy is placed on top.
    parts.sort(function(a, b) { return b.layer.index - a.layer.index || b.index - a.index; });
    return { index: index + 1, parts: parts, bounds: bounds, quantity: item.quantity, w: bounds.w * mm, h: bounds.h * mm };
  });
  var summaryBudget = copyCount * 240 + partCount * 24;
  for (var i = 0; i < layers.length; i++) summaryBudget += 128 + 12 * Math.min(layers[i].sourceName.length + 15, 255);
  if (summaryBudget > 192 * 1024) fail('Gang-sheet placement report exceeds the native response budget');
  designs.sort(function(a, b) { return b.h - a.h || b.w - a.w || a.index - b.index; });
  var rows = [], plan = [], top = height - margin;
  for (var d = 0; d < designs.length; d++) {
    var design = designs[d];
    if (design.w > width - 2 * margin + fitEpsilon) fail('Patch ' + design.index + ' is wider than the usable sheet');
    for (var rep = 1; rep <= design.quantity; rep++) {
      var shelf = null;
      for (var row = 0; row < rows.length; row++) {
        if (rows[row].x + design.w <= width - margin + fitEpsilon) { shelf = rows[row]; break; }
      }
      if (!shelf) {
        if (top - design.h < margin - fitEpsilon) fail('Requested patches do not fit on one sheet with the specified margins and gap');
        shelf = { top: top, x: margin };
        rows.push(shelf);
        top -= design.h + gap;
      }
      plan.push({ design: design, repeat: rep, x: shelf.x, y: shelf.top - design.h });
      shelf.x += design.w + gap;
    }
  }

  var targetIndex = before + 1, target = null, pageName = args.pageName === undefined ? 'Gang Sheet' : args.pageName;
  try {
    doc.AddPages(1);
    if (doc.Pages.Count !== targetIndex) fail('New gang-sheet page count verification failed');
    target = doc.Pages.Item(targetIndex);
    if (!target || target.Index !== targetIndex) fail('New gang-sheet page identity unavailable');
    target.SetSize(width / mm, height / mm);
    target.Name = pageName;
    target.Activate();
    if (!close(target.SizeWidth, width / mm) || !close(target.SizeHeight, height / mm) ||
        String(target.Name) !== pageName || doc.ActivePage.Index !== targetIndex) fail('New gang-sheet size, name, or activation verification failed');
    if (count(target.Shapes, 10000, 'Destination object count') !== 0) fail('New page includes unexpected artwork');
    var originX = finite(target.LeftX, 'Destination left bound'), originY = finite(target.BottomY, 'Destination bottom bound');
    var usedNames = Object.create(null), existingLayers = count(target.Layers, 1000, 'Destination layer count');
    for (var ei = 1; ei <= existingLayers; ei++) usedNames[String(target.Layers.Item(ei).Name)] = true;
    for (var l = layers.length - 1; l >= 0; l--) {
      var source = layers[l], label = source.sourceName, suffix = 1;
      while (usedNames[label]) {
        var marker = ' (Gang ' + suffix++ + ')';
        label = source.sourceName.slice(0, 255 - marker.length) + marker;
      }
      usedNames[label] = true;
      source.target = target.CreateLayer(label);
      if (!source.target || String(source.target.Name) !== label || optionalTrue(source.target, 'Master') || optionalTrue(source.target, 'IsSpecialLayer')) {
        fail('Destination layer creation could not be verified: ' + label);
      }
      source.targetName = label;
    }

    var createdIds = Object.create(null), copies = [];
    for (var p = 0; p < plan.length; p++) {
      var slot = plan[p], group = slot.design, copiedIds = [];
      var dx = originX + slot.x / mm - group.bounds.x, dy = originY + slot.y / mm - group.bounds.y;
      for (var q = 0; q < group.parts.length; q++) {
        var part = group.parts[q], destination = part.layer.target, originalCount = destination.Shapes.Count;
        var copy = part.shape.CopyToLayer(destination), copyId = id(copy);
        if (sourceIds[copyId] || createdIds[copyId] || destination.Shapes.Count !== originalCount + 1 ||
            !copy.Layer || String(copy.Layer.Name) !== part.layer.targetName) fail('Separate destination artwork copy could not be verified');
        createdIds[copyId] = true;
        var original = part.box, current = geometry(copy);
        if (!close(current.w, original.w) || !close(current.h, original.h) || copy.Type !== part.shape.Type) fail('Native copy changed the artwork dimensions or type');
        var moveX = original.x + dx - current.x, moveY = original.y + dy - current.y;
        copy.Move(moveX, moveY);
        verifyBox(geometry(copy), original, dx, dy, 'Copied artwork dimensions or position could not be verified');
        if (part.painted) {
          var actual = paintBounds(copy, geometry(copy));
          if (!actual) fail('Copied artwork outline bounds are unavailable');
          verifyBox(actual, part.painted, dx, dy, 'Copied artwork outline bounds changed');
        }
        copiedIds.push(copyId);
      }
      copies.push({ itemIndex: group.index, copyIndex: slot.repeat, xMm: slot.x, yMm: slot.y,
        widthMm: group.w, heightMm: group.h, copiedIds: copiedIds });
    }
    for (var l = 0; l < layers.length; l++) {
      var source = layers[l], destination = source.target;
      destination.Printable = source.printable;
      destination.Visible = source.visible;
      destination.Editable = source.editable;
      if (flag(destination, 'Printable') !== source.printable || flag(destination, 'Visible') !== source.visible ||
          flag(destination, 'Editable') !== source.editable) fail('Destination layer settings could not be verified');
    }
    if (count(target.Shapes, 10000, 'Destination object count') !== partCount || doc.Unit !== unit ||
        doc.Pages.Count !== targetIndex || doc.ActivePage.Index !== targetIndex) fail('Final gang-sheet state could not be verified');

    // CorelDRAW can report a shape's coordinates relative to the active page.
    // Read the original geometry on the same page as the preflight snapshot.
    sourcePage.Activate();
    if (doc.ActivePage.Index !== sourceIndex) fail('Source page could not be activated to verify the original artwork');
    var checked = Object.create(null), remaining = Object.keys(sources).length;
    for (var layerIndex = 0; layerIndex < layers.length; layerIndex++) {
      var sourceLayer = layers[layerIndex], originalLayer = sourcePage.Layers.Item(sourceLayer.index);
      if (!originalLayer || String(originalLayer.Name) !== sourceLayer.sourceName) fail('A source layer changed identity during copy');
      var currentRoots = originalLayer.Shapes, rootCount = count(currentRoots, 10000, 'Source layer root count during verification');
      for (var rootIndex = 1; rootIndex <= rootCount; rootIndex++) {
        var originalShape = currentRoots.Item(rootIndex), originalId = id(originalShape), original = sources[originalId];
        if (!original) continue;
        if (checked[originalId] || original.layer.index !== sourceLayer.index) fail('A source object changed layer or appeared more than once');
        verifyBox(geometry(originalShape), original.box, 0, 0, 'A source object changed bounds during copy');
        checked[originalId] = true;
        remaining--;
      }
    }
    if (remaining !== 0) fail('A source object changed identity or left the source page during copy');
    target.Activate();
    if (doc.ActivePage.Index !== targetIndex) fail('Prepared gang-sheet page could not be reactivated');
    return { sourcePageIndex: sourceIndex, pageIndex: targetIndex, pageName: pageName,
      sheetWidthMm: width, sheetHeightMm: height, marginMm: margin, gapMm: gap,
      boundsMode: geometryCount ? (outlineCount ? 'mixed' : 'geometry') : 'outline',
      patchCount: copyCount, objectCount: partCount, copies: copies,
      layers: layers.map(function(entry) { return { sourceName: entry.sourceName, targetName: entry.targetName,
        printable: entry.printable, visible: entry.visible, editable: entry.editable }; }) };
  } catch (error) {
    if (target && doc.Pages.Count === targetIndex && target.Index === targetIndex) {
      try {
        target.Delete();
        if (doc.Pages.Count !== before) fail('Prepared page removal could not be verified');
        sourcePage.Activate();
        if (doc.ActivePage.Index !== sourceIndex) fail('Source page reactivation could not be verified');
      } catch (rollbackError) {
        fail(String(error.message || error) + '; gang-sheet cleanup failed: ' + String(rollbackError.message || rollbackError));
      }
    }
    throw error;
  }
}

export function buildGangSheetOperation(toolName) {
  if (toolName !== name) return null;
  return { body: `return (${createGangSheet.toString()})(doc,args);`, mutates: true, label: 'MCP create gang sheet' };
}
