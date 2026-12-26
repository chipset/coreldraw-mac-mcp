const id = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const coordinate = { type: 'number', minimum: -1e6, maximum: 1e6 };
const nodeIndex = { type: 'integer', minimum: 1, maximum: 1000000 };

function tool(suffix, description, properties, required) {
  return { name: `coreldraw_${suffix}`, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } };
}

export const advancedArtworkTools = [
  tool('trace_bitmap', 'PowerTRACE one native bitmap in logo mode and keep the source. Returns the new vector shape IDs. Use a transparent or contrasting background and review the result before production.', {
    id, smoothing: { type: 'integer', minimum: -1, maximum: 100 },
    detail: { type: 'integer', minimum: 0, maximum: 100 }, removeBackground: { type: 'boolean' },
  }, ['id']),
  tool('edit_curve_nodes', 'Move native curve nodes to absolute document coordinates. Node indices are one-based as reported by inspect_curve. Validates every index and verifies readback.', {
    id, nodes: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'object',
      properties: { index: nodeIndex, x: coordinate, y: coordinate }, required: ['index', 'x', 'y'], additionalProperties: false } },
  }, ['id', 'nodes']),
  tool('join_curve_nodes', 'Merge two ending nodes on the same native curve using one-based indices and verify the resulting node count.', {
    id, first: nodeIndex, second: nodeIndex,
  }, ['id', 'first', 'second']),
  tool('simplify_curve', 'Reduce native curve nodes. Amount is CorelDRAW’s reduction setting, not a geometric tolerance. Returns observed before and after counts.', {
    id, amount: { type: 'number', minimum: 0, maximum: 100 },
  }, ['id', 'amount']),
  tool('create_exterior_cut', 'Create exactly one separate closed exterior cut curve from vector artwork or one bitmap. Source artwork is retained. Disconnected exterior paths and overlapping existing cuts are rejected. Offset and stroke width use document units, defaulting to 2 mm and 0.1 mm.', {
    ids: { type: 'array', minItems: 1, maxItems: 200, uniqueItems: true, items: id },
    offset: { type: 'number', minimum: 0, maximum: 1e6 },
    width: { type: 'number', exclusiveMinimum: 0, maximum: 1e4 },
    color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
    cutLayer: { type: 'string', minLength: 1, maxLength: 255 },
  }, ['ids']),
];

// Runs inside CorelDRAW. Native callable members do not reliably support typeof checks.
function artworkRuntime() {
  var CURVE = 3, BITMAP = 5, GROUP = 7;

  function number(value, what) {
    if (typeof value !== 'number' || !isFinite(value)) throw new Error('Native ' + what + ' is unavailable');
    return value;
  }

  function count(collection, what) {
    var n = number(collection && collection.Count, what);
    if (n < 0 || Math.floor(n) !== n) throw new Error('Invalid native ' + what);
    return n;
  }

  function items(collection, what, max) {
    var n = count(collection, what);
    if (n > max) throw new Error(what + ' exceeds ' + max);
    var result = [];
    for (var i = 1; i <= n; i++) {
      var value = collection.Item(i);
      if (!value) throw new Error('Native ' + what + ' item ' + i + ' is unavailable');
      result.push(value);
    }
    return result;
  }

  function shapeId(shape) {
    var id = number(shape && shape.StaticID, 'shape ID');
    if (id < 1 || Math.floor(id) !== id) throw new Error('Invalid native shape ID');
    return id;
  }

  function flag(value, what) {
    if (value === true || value === 1 || value === -1) return true;
    if (value === false || value === 0) return false;
    throw new Error('Native ' + what + ' is unavailable');
  }

  function curveOf(shape) {
    if (!shape || shape.Type !== CURVE || !shape.Curve) throw new Error('Target must be a native curve');
    return shape.Curve;
  }

  function nodeAt(curve, index) {
    if (index > count(curve.Nodes, 'node count')) throw new Error('Curve node index out of range: ' + index);
    var node = curve.Nodes.Item(index);
    if (!node) throw new Error('Native node is unavailable at index ' + index);
    return node;
  }

  function bounds(shape) {
    var box = [number(shape.LeftX, 'left bound'), number(shape.BottomY, 'bottom bound'),
      number(shape.RightX, 'right bound'), number(shape.TopY, 'top bound')];
    if (box[0] > box[2] || box[1] > box[3]) throw new Error('Invalid native shape bounds');
    return box;
  }

  function sameBounds(first, second, tolerance) {
    return first.every(function(value, i) { return Math.abs(value - second[i]) <= tolerance; });
  }

  function boxesMeet(a, b) {
    return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  }

  function containsBox(outer, inner, allowance) {
    return outer[0] <= inner[0] + allowance && outer[1] <= inner[1] + allowance &&
      outer[2] >= inner[2] - allowance && outer[3] >= inner[3] - allowance;
  }

  function pathsOf(shape) {
    var paths = items(curveOf(shape).SubPaths, 'curve subpaths', 200);
    if (!paths.length) throw new Error('CorelDRAW returned an empty curve');
    return paths;
  }

  function closed(path) { return flag(path.Closed, 'subpath closure'); }

  function loopOf(shape) {
    var paths = pathsOf(shape), box = bounds(shape);
    if (paths.length !== 1 || !closed(paths[0]) || count(paths[0].Segments, 'segments') < 1 ||
        box[0] === box[2] || box[1] === box[3]) throw new Error('A cut must be a single closed path with positive dimensions');
    var curve = curveOf(shape), area = null;
    try { if (typeof curve.Area === 'number' && isFinite(curve.Area)) area = Math.abs(curve.Area); } catch (_) {}
    if (area === 0) throw new Error('Cut path has zero native area');
    var node = paths[0].Nodes.Item(1);
    return { shape: shape, curve: curve, path: paths[0], box: box, area: area,
      x: number(node && node.PositionX, 'node x'), y: number(node && node.PositionY, 'node y') };
  }

  function inside(outer, inner) {
    return flag(outer.path.IsPointInside(inner.x, inner.y), 'point containment');
  }

  function crosses(first, second) {
    return flag(first.curve.IntersectsWith(second.curve), 'curve intersection');
  }

  function leaves(roots, rejectEffects) {
    var out = [], seen = Object.create(null), total = 0;
    function visit(shape, depth) {
      var id = shapeId(shape);
      if (depth > 30 || ++total > 1000) throw new Error('Artwork exceeds group traversal limits');
      if (seen[id]) throw new Error('Select each artwork object once without overlapping groups');
      seen[id] = true;
      if (rejectEffects && count(shape.Effects, 'shape effects')) throw new Error('Convert live effects before making a cut path');
      if (rejectEffects) {
        var clip = shape.PowerClip;
        if (clip && clip.Shapes && count(clip.Shapes, 'PowerClip contents')) throw new Error('Flatten PowerClip artwork before making a cut path');
      }
      if (shape.Type === GROUP) items(shape.Shapes, 'group contents', 1000).forEach(function(child) { visit(child, depth + 1); });
      else out.push(shape);
    }
    roots.forEach(function(root) { visit(root, 0); });
    return out;
  }

  function traceBitmap(shape, smoothing, detail, removeBackground) {
    if (shape.Type !== BITMAP || !shape.Bitmap) throw new Error('PowerTRACE requires one native bitmap');
    // Logo preset and mixed color mode were validated in the user's Mac macro.
    var trace = shape.Bitmap.Trace(2, smoothing, detail, 99, 0, 0, false, removeBackground, false);
    if (!trace) throw new Error('PowerTRACE did not start');
    var roots = items(trace.Finish(), 'PowerTRACE output', 500);
    var vectors = leaves(roots, false);
    if (!vectors.length || vectors.some(function(item) { return item.Type !== CURVE; })) {
      throw new Error('PowerTRACE did not return vector curves');
    }
    return { roots: roots, vectors: vectors };
  }

  function verifiedCopy(source, work, tolerance) {
    var copy = source.CopyToLayer(work);
    if (shapeId(copy) === shapeId(source) || !sameBounds(bounds(source), bounds(copy), tolerance)) {
      throw new Error('Native copy did not preserve artwork geometry');
    }
    return copy;
  }

  function vectorArtwork(sources, work, tolerance, paint) {
    var result = [];
    sources.forEach(function(source) {
      var copy = verifiedCopy(source, work, tolerance);
      if (copy.Type !== CURVE) copy.ConvertToCurves();
      var paths = pathsOf(copy), allClosed = paths.every(closed);
      var hasStroke = copy.Outline.Type !== 0 && number(copy.Outline.Width, 'outline width') > 0;
      if (!allClosed && (!hasStroke || copy.Fill.Type !== 0 || paths.some(closed))) {
        throw new Error('Open artwork must be an unfilled visible stroke');
      }
      if (hasStroke) {
        var copyId = shapeId(copy);
        var stroke = copy.Outline.ConvertToObject();
        leaves([stroke], false).forEach(function(part) {
          if (!pathsOf(part).every(closed)) throw new Error('Native stroke outline is open');
          result.push(part);
        });
        if (shapeId(stroke) === copyId) return;
      }
      if (allClosed) {
        copy.Fill.ApplyUniformFill(paint);
        copy.Outline.SetNoOutline();
        result.push(copy);
      }
    });
    return result;
  }

  function boundary(shapes, bias) {
    if (!shapes.length) throw new Error('No outlineable artwork remains');
    var range = host.CreateShapeRange(), left = Infinity, bottom = Infinity;
    shapes.forEach(function(shape) {
      var box = bounds(shape);
      left = Math.min(left, box[0]);
      bottom = Math.min(bottom, box[1]);
      range.Add(shape);
    });
    var result = range.CreateBoundary(left - bias, bottom - bias, true, false);
    if (!result) throw new Error('CorelDRAW could not create an exterior boundary');
    return result;
  }

  function exteriorLoops(shape, work) {
    var loops = pathsOf(shape).map(function(path) {
      if (!closed(path)) throw new Error('CorelDRAW returned an open boundary');
      var single = work.CreateCurve(path.GetCopy());
      single.Outline.SetNoOutline();
      return loopOf(single);
    });
    return loops.filter(function(loop) {
      return !loops.some(function(other) {
        if (other === loop || !boxesMeet(loop.box, other.box)) return false;
        if (crosses(loop, other)) throw new Error('Boundary loops touch or cross');
        return containsBox(other.box, loop.box, 0) && inside(other, loop);
      });
    });
  }

  function expand(loop, offset, paint) {
    loop.shape.Fill.ApplyUniformFill(paint);
    var control = shapeId(loop.shape);
    // Explicit Color objects and all arguments are required by the Mac dispatcher.
    var effect = loop.shape.CreateContour(1, offset, 1, 0, paint, paint, paint, 0, 0, 0, 2, 0);
    if (!effect) throw new Error('CorelDRAW did not create an outside offset');
    var detached = items(effect.Separate(), 'separated contour', 200).filter(function(shape) { return shapeId(shape) !== control; });
    var parts = leaves(detached, false);
    parts.forEach(function(part) {
      if (!pathsOf(part).every(closed)) throw new Error('CorelDRAW returned an open offset');
      part.Outline.SetNoOutline();
    });
    if (!parts.some(function(part) {
      var box = bounds(part);
      return box[0] < loop.box[0] && box[1] < loop.box[1] && box[2] > loop.box[2] && box[3] > loop.box[3];
    })) throw new Error('The native offset did not enclose its source path');
    return parts;
  }

  function createExteriorCut() {
    var cutName = args.cutLayer === undefined ? 'Sticker Kiss Cut' : args.cutLayer.trim();
    if (!cutName) throw new Error('Cut layer name cannot be blank');
    var bias = number(host.ConvertUnits(1, 3, doc.Unit), 'document-unit conversion');
    if (!(bias > 0)) throw new Error('CorelDRAW could not convert millimeters to document units');
    var offset = args.offset === undefined ? 2 * bias : args.offset;
    var width = args.width === undefined ? bias / 10 : args.width, tolerance = bias / 200;
    var roots = items(getShapes(args.ids), 'selected artwork', 200);
    var sources = leaves(roots, true);
    if (!sources.length) throw new Error('Select vector artwork or one bitmap');
    if (roots.concat(sources).some(function(shape) {
      return String(shape.Layer.Name).toLowerCase() === cutName.toLowerCase();
    })) throw new Error('Select source artwork outside the destination cut layer');
    var containsBitmap = sources.some(function(source) { return source.Type === BITMAP; });
    if (containsBitmap && (roots.length !== 1 || roots[0].Type !== BITMAP)) {
      throw new Error('Select one bitmap alone or use vector-only artwork');
    }

    var layers = items(page.Layers, 'page layers', 1000);
    var matches = layers.filter(function(candidate) { return String(candidate.Name).toLowerCase() === cutName.toLowerCase(); });
    if (matches.length > 1) throw new Error('Cut layer name is ambiguous');
    var destination = matches[0], existing = destination ? items(destination.Shapes, 'existing cuts', 1000) : [];
    var existingIds = existing.map(shapeId);
    if (destination && (!flag(destination.Visible, 'cut layer visibility') || !flag(destination.Editable, 'cut layer editability'))) {
      throw new Error('Show and unlock the cut layer');
    }
    var workName = '__MCP cut ' + new Date().getTime();
    if (layers.some(function(candidate) { return String(candidate.Name) === workName; })) throw new Error('Temporary cut layer already exists');

    var scratch, cut, createdDestination = false;
    var black = color('#000000'), cutColor = args.color === undefined ? '#FF00FF' : args.color.toUpperCase();
    var paint = color(cutColor);
    try {
      var work = page.CreateLayer(workName);
      if (!work || String(work.Name) !== workName) throw new Error('CorelDRAW could not create a verified temporary cut layer');
      scratch = work;
      var artwork = containsBitmap ? traceBitmap(verifiedCopy(sources[0], scratch, tolerance), -1, 85, true).vectors :
        vectorArtwork(sources, scratch, tolerance, black);
      var sourceLoops = exteriorLoops(boundary(artwork, bias), scratch), loops = sourceLoops;
      if (offset > 0 && sourceLoops.length) {
        var offsets = [];
        sourceLoops.forEach(function(loop) { offsets = offsets.concat(expand(loop, offset, black)); });
        loops = exteriorLoops(boundary(offsets, bias), scratch);
      }
      if (loops.length !== 1) throw new Error('Artwork must yield exactly one exterior cut path; found ' + loops.length);
      var exterior = loops[0];
      if (!sourceLoops.length || !sourceLoops.every(function(loop) {
        return containsBox(exterior.box, loop.box, tolerance) &&
          (!offset || (inside(exterior, loop) && !crosses(exterior, loop)));
      }) || !artwork.every(function(part) { return containsBox(exterior.box, bounds(part), tolerance); })) {
        throw new Error('The final exterior path did not enclose the source artwork');
      }
      existing.forEach(function(shape) {
        if (!boxesMeet(exterior.box, bounds(shape))) return;
        var old = loopOf(shape);
        if (sameBounds(exterior.box, old.box, tolerance) || crosses(exterior, old) || inside(exterior, old) || inside(old, exterior)) {
          throw new Error('An existing path overlaps this cut on the destination layer');
        }
      });

      if (!destination) {
        var newLayer = page.CreateLayer(cutName);
        if (!newLayer || String(newLayer.Name) !== cutName) throw new Error('CorelDRAW could not create a verified cut layer');
        destination = newLayer;
        createdDestination = true;
        destination.Printable = false;
        if (flag(destination.Printable, 'cut layer printability')) throw new Error('Native cut layer could not be made nonprinting');
      }
      var candidate = destination.CreateCurve(exterior.curve), cutId = shapeId(candidate);
      if (existingIds.indexOf(cutId) !== -1 || cutId === shapeId(exterior.shape) ||
          String(candidate.Layer.Name) !== String(destination.Name)) {
        throw new Error('CorelDRAW did not create a new curve on the cut layer');
      }
      cut = candidate;
      var measured = loopOf(cut);
      if (!sameBounds(measured.box, exterior.box, tolerance)) throw new Error('The final cut changed geometry');
      cut.Fill.ApplyNoFill();
      cut.Outline.Color.CopyAssign(paint);
      cut.Outline.Style = host.OutlineStyles.Item(0);
      cut.Outline.Width = width;
      var stroke = String(cut.Outline.Color.HexValue).replace(/^#/, '').toUpperCase();
      if (cut.Fill.Type !== 0 || number(cut.Outline.Type, 'cut outline type') === 0 || stroke !== cutColor.slice(1) ||
          Math.abs(number(cut.Outline.Width, 'cut stroke width') - width) > Math.min(tolerance, width / 2)) {
        throw new Error('CorelDRAW did not apply the requested cut style');
      }
      var result = { object: describeShape(cut), closed: true, subpathCount: 1, bounds: measured.box,
        area: measured.area, unit: doc.Unit, offset: offset, width: width,
        layerPrintable: flag(destination.Printable, 'cut layer printability') };
      scratch.Delete();
      if (items(page.Layers, 'page layers', 1002).some(function(item) { return String(item.Name) === workName; })) {
        throw new Error('CorelDRAW did not remove the temporary cut layer');
      }
      scratch = null;
      return result;
    } catch (error) {
      var cleanupErrors = [];
      try {
        if (createdDestination) destination.Delete();
        else if (cut) cut.Delete();
      } catch (_) { cleanupErrors.push('cut output'); }
      try { if (scratch) scratch.Delete(); } catch (_) { cleanupErrors.push('scratch layer'); }
      if (cleanupErrors.length) throw new Error(String(error.message || error) + '; cleanup incomplete: ' + cleanupErrors.join(', '));
      throw error;
    }
  }

  if (operation === 'create_exterior_cut') return createExteriorCut();
  var source = getShape(args.id);
  if (operation === 'trace_bitmap') {
    var traceSourceId = shapeId(source), priorBounds = bounds(source);
    var traced = traceBitmap(source, args.smoothing === undefined ? -1 : args.smoothing,
      args.detail === undefined ? 85 : args.detail, args.removeBackground !== false);
    var tracedIds = traced.roots.map(shapeId), curveIds = traced.vectors.map(shapeId);
    var retained = getShape(traceSourceId);
    if (retained.Type !== BITMAP || tracedIds.indexOf(traceSourceId) !== -1 || !sameBounds(priorBounds, bounds(retained), 0)) {
      throw new Error('PowerTRACE source preservation could not be verified');
    }
    return { sourceId: traceSourceId, sourcePreserved: true, shapeIds: tracedIds, curveIds: curveIds };
  }

  var curve = curveOf(source);
  if (operation === 'edit_curve_nodes') {
    var seen = Object.create(null);
    var edits = args.nodes.map(function(edit) {
      if (seen[edit.index]) throw new Error('Duplicate curve node index: ' + edit.index);
      seen[edit.index] = true;
      var node = nodeAt(curve, edit.index);
      return { edit: edit, node: node, x: number(node.PositionX, 'node x'), y: number(node.PositionY, 'node y') };
    });
    var attempted = 0;
    try {
      edits.forEach(function(entry) { attempted++; entry.node.SetPosition(entry.edit.x, entry.edit.y); });
      return { shapeId: shapeId(source), nodes: edits.map(function(entry) {
        var x = number(entry.node.PositionX, 'node x'), y = number(entry.node.PositionY, 'node y');
        if (Math.abs(x - entry.edit.x) > 1e-4 || Math.abs(y - entry.edit.y) > 1e-4) {
          throw new Error('Native node position readback did not match the requested position');
        }
        return { index: entry.edit.index, x: x, y: y };
      }) };
    } catch (error) {
      var restored = true;
      for (var i = attempted - 1; i >= 0; i--) {
        var original = edits[i];
        try {
          original.node.SetPosition(original.x, original.y);
          if (Math.abs(number(original.node.PositionX, 'node x') - original.x) > 1e-4 ||
              Math.abs(number(original.node.PositionY, 'node y') - original.y) > 1e-4) restored = false;
        } catch (_) { restored = false; }
      }
      if (!restored) throw new Error(String(error.message || error) + '; original node positions could not be restored');
      throw error;
    }
  }

  var before = count(curve.Nodes, 'node count');
  if (operation === 'join_curve_nodes') {
    if (args.first === args.second) throw new Error('Choose two different ending nodes');
    var first = nodeAt(curve, args.first), second = nodeAt(curve, args.second);
    if (!flag(first.IsEnding, 'node endpoint status') || !flag(second.IsEnding, 'node endpoint status')) {
      throw new Error('Choose two ending nodes on open subpaths');
    }
    first.JoinWith(second);
    var joined = count(curveOf(source).Nodes, 'node count after join');
    if (joined !== before - 1) throw new Error('Native node count did not confirm the join');
    return { shapeId: shapeId(source), before: before, after: joined, joined: true };
  }

  if (args.amount > 0) curve.AutoReduceNodes(args.amount, false);
  var after = count(curveOf(source).Nodes, 'simplified node count');
  if (after < 1 || after > before) throw new Error('Native simplification returned an unexpected node count');
  return { shapeId: shapeId(source), before: before, after: after, changed: after < before };
}

export function buildAdvancedArtworkOperation(name) {
  if (!advancedArtworkTools.some(tool => tool.name === name)) return null;
  const operation = name.slice('coreldraw_'.length);
  return { body: `var operation=${JSON.stringify(operation)};return (${artworkRuntime.toString()})();`,
    mutates: true, label: `MCP ${operation.replaceAll('_', ' ')}` };
}
