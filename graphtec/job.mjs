// CE8000 manual 5-3, 5-5 and 5-6: Type 2 corner centerlines, 6 mm
// scan clearance, and conservative margins measured from the outer stroke.
const EPS = 1e-7;
const MAX_COORD = 1_000_000;
const MAX_BYTES = 2 * 1024 * 1024;
const STEPS = [0.1, 0.05, 0.025, 0.01];
const CUT_ORDERS = ['source', 'nearest'];
const MAX_WEED_LINES = 200;
// Narrower gaps between designs are left alone rather than cut through.
const MIN_GUTTER_MM = 1;
const clean = value => Number(value.toFixed(9));
const fail = message => { throw new Error(`Invalid Graphtec job: ${message}`); };
const same = (a, b) => Math.abs(a - b) <= EPS;

function record(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`);
  if (Object.keys(value).some(key => !fields.includes(key))) fail(`${label} has an unsupported field`);
}

function number(value, label, min = -MAX_COORD, max = MAX_COORD) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(`${label} must be finite and between ${min} and ${max}`);
  return value;
}

function text(value, label, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${label} must be a nonempty string of at most ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(value)) fail(`${label} contains unsupported control characters`);
}

// Bound traversal before JSON.stringify, including deeply nested or cyclic inputs.
function checkJSON(value) {
  let fields = 0;
  const active = new Set();
  function visit(item, depth) {
    if (depth > 12) fail('JSON nesting depth exceeds limit');
    if (++fields > 60_000) fail('JSON field count exceeds limit');
    if (item === null || typeof item === 'boolean') return;
    if (typeof item === 'string') { if (item.length > 65_536) fail('JSON string exceeds size limit'); return; }
    if (typeof item === 'number') { number(item, 'JSON number', -Number.MAX_VALUE, Number.MAX_VALUE); return; }
    if (typeof item !== 'object') fail('only JSON values are supported');
    const prototype = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) fail('only plain JSON objects are supported');
    if (active.has(item)) fail('cyclic JSON is unsupported');
    active.add(item);
    if (Array.isArray(item) && item.length > 4000) fail('JSON array limit 4000 exceeded');
    const keys = Object.keys(item);
    if (keys.length > (Array.isArray(item) ? 4000 : 64)) fail('JSON array limit 4000 or object field limit 64 exceeded');
    if (Object.getOwnPropertySymbols(item).length) fail('only JSON fields are supported');
    for (const key of keys) {
      if (key.length > 256 || ['__proto__', 'constructor', 'prototype'].includes(key)) fail('unsupported JSON field');
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || descriptor.get || descriptor.set) fail('JSON accessors are unsupported');
      visit(descriptor.value, depth + 1);
    }
    active.delete(item);
  }
  visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_BYTES) fail('serialized job size exceeds 2 MiB');
}

function bounds(value, label) {
  record(value, ['x', 'y', 'width', 'height'], label);
  number(value.x, `${label}.x`); number(value.y, `${label}.y`);
  number(value.width, `${label}.width`, EPS, 50_000);
  number(value.height, `${label}.height`, EPS, 50_000);
  number(value.x + value.width, `${label} right`);
  number(value.y + value.height, `${label} top`);
}

function source(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('source must be an object');
  text(value.documentId, 'source.documentId');
  number(value.pageIndex, 'source.pageIndex', 0, 100_000);
  if (!Number.isInteger(value.pageIndex)) fail('source.pageIndex must be an integer');
  checkJSON(value);
}

function settings(value) {
  number(value.lengthMm, 'registration length', 5, 20);
  number(value.thicknessMm, 'registration thickness', 0.3, 1);
  number(value.gapMm, 'registration gap', 0, 1000);
  if (value.gapMm + EPS < value.lengthMm + value.thicknessMm / 2 + 6) fail('registration gap does not leave 6 mm scan clearance');
}

function layout(sheet, art, registration) {
  const half = registration.thicknessMm / 2;
  const width = art.width + 2 * registration.gapMm;
  const height = art.height + 2 * registration.gapMm;
  if (width > sheet.widthMm - 30 - 2 * half + EPS || height > sheet.heightMm - 54 - 2 * half + EPS) fail('artwork and registration frame do not fit sheet margins; scaling is not permitted');
  const left = clean((sheet.widthMm - width) / 2);
  const bottom = clean((sheet.heightMm - 20 - height) / 2);
  return { left, bottom, right: clean(left + width), top: clean(bottom + height) };
}

function pointsFor(frame) {
  return [
    { label: 'P1', x: frame.right, y: frame.bottom },
    { label: 'P2', x: frame.right, y: frame.top },
    { label: 'P3', x: frame.left, y: frame.bottom },
    { label: 'P4', x: frame.left, y: frame.top },
  ];
}

function markVertices(point, length) {
  const right = point.label === 'P1' || point.label === 'P2';
  const top = point.label === 'P2' || point.label === 'P4';
  return [
    { x: clean(point.x + (right ? -length : length)), y: point.y },
    { x: point.x, y: point.y },
    { x: point.x, y: clean(point.y + (top ? -length : length)) },
  ];
}

function blankingFor(points, registration) {
  const padding = registration.thicknessMm / 2 + 6;
  return points.map(point => {
    const vertices = markVertices(point, registration.lengthMm);
    return {
      x: clean(Math.min(...vertices.map(p => p.x)) - padding),
      y: clean(Math.min(...vertices.map(p => p.y)) - padding),
      width: clean(registration.lengthMm + 2 * padding),
      height: clean(registration.lengthMm + 2 * padding),
    };
  });
}

function assertExpected(actual, expected, label) {
  record(actual, Object.keys(expected), label);
  for (const [key, value] of Object.entries(expected)) {
    if (typeof value === 'number') {
      number(actual[key], `${label}.${key}`);
      if (!same(actual[key], value)) fail(`${label}.${key} does not match registration geometry`);
    } else if (actual[key] !== value) fail(`${label}.${key} does not match registration identity`);
  }
}

function nondegenerate(points) {
  const a = points[0];
  const b = points.find(p => !same(p.x, a.x) || !same(p.y, a.y));
  return b && points.some(p => Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) > EPS);
}

function paths(value, art, frame) {
  if (!Array.isArray(value) || !value.length || value.length > 100) fail('cut paths must contain 1 to 100 paths');
  let count = 0;
  for (const path of value) {
    record(path, ['sourceId', 'closed', 'points'], 'cut path');
    text(path.sourceId, 'cut path sourceId');
    if (path.closed !== true) fail('every cut path must be closed');
    if (!Array.isArray(path.points) || path.points.length < 3) fail('cut path requires at least three points');
    count += path.points.length;
    if (count > 4000) fail('cut paths exceed 4000 points');
    for (const point of path.points) {
      record(point, ['x', 'y'], 'cut point');
      number(point.x, 'cut point x'); number(point.y, 'cut point y');
      if (point.x < art.x - EPS || point.x > art.x + art.width + EPS || point.y < art.y - EPS || point.y > art.y + art.height + EPS) fail('cut point lies outside artwork bounds');
      if (frame && (point.x < frame.left - EPS || point.x > frame.right + EPS || point.y < frame.bottom - EPS || point.y > frame.top + EPS)) fail('cut point lies outside registration frame');
    }
    if (!nondegenerate(path.points)) fail('cut path is degenerate');
  }
  return count;
}

// Version 2 jobs add cut ordering, overcut and an optional weed box with gutter lines.
// The weed geometry is derived from the artwork and cut paths, and validation re-derives it.
function weedMarginLimit(registration) {
  // Keep the weed box corner outside each mark's blanked scan area.
  return registration.gapMm - registration.lengthMm - registration.thicknessMm / 2 - 6;
}

function pathBox(points) {
  return {
    left: Math.min(...points.map(p => p.x)), right: Math.max(...points.map(p => p.x)),
    bottom: Math.min(...points.map(p => p.y)), top: Math.max(...points.map(p => p.y)),
  };
}

// Candidate lines must clear cut geometry AND the independent printable objects.
function gutterLines(paths, box, printableBounds) {
  const boxes = paths.map(path => pathBox(path.points));
  const lines = [];
  for (const [low, high, vertical] of [['left', 'right', true], ['bottom', 'top', false]]) {
    const intervals = boxes.map(b => [b[low], b[high]]).sort((a, b) => a[0] - b[0]);
    let end = intervals[0][1];
    for (const [start, stop] of intervals.slice(1)) {
      if (start - end >= MIN_GUTTER_MM) {
        const at = clean((end + start) / 2);
        if (!printableBounds?.length) fail('weed lines require verified printable bounds; prepare this job again from the artwork');
        const clear = printableBounds.every(rect => {
          const from = vertical ? rect.x : rect.y;
          const to = from + (vertical ? rect.width : rect.height);
          return at <= from - MIN_GUTTER_MM / 2 || at >= to + MIN_GUTTER_MM / 2;
        });
        if (clear) lines.push({ points: vertical
          ? [{ x: at, y: box.bottom }, { x: at, y: box.top }]
          : [{ x: box.left, y: at }, { x: box.right, y: at }] });
      }
      end = Math.max(end, stop);
    }
  }
  if (lines.length > MAX_WEED_LINES) fail(`weed lines exceed ${MAX_WEED_LINES}`);
  return lines;
}

function weedGeometry(marginMm, withLines, art, paths, printableBounds) {
  const box = {
    left: clean(art.x - marginMm), bottom: clean(art.y - marginMm),
    right: clean(art.x + art.width + marginMm), top: clean(art.y + art.height + marginMm),
  };
  if (printableBounds !== undefined) {
    if (!withLines || !Array.isArray(printableBounds) || !printableBounds.length || printableBounds.length > 3000) {
      fail('weed line printable bounds must contain between 1 and 3000 rectangles');
    }
    for (const rect of printableBounds) {
      bounds(rect, 'printable bounds');
      if (rect.x < art.x - EPS || rect.y < art.y - EPS ||
          rect.x + rect.width > art.x + art.width + EPS || rect.y + rect.height > art.y + art.height + EPS) {
        fail('printable bounds lie outside the artwork');
      }
    }
  }
  return { marginMm, gutterLines: withLines, box, lines: withLines ? gutterLines(paths, box, printableBounds) : [],
    ...(printableBounds ? { printableBounds } : {}) };
}

function checkCutSettings(order, overcutMm, marginMm, registration) {
  if (!CUT_ORDERS.includes(order)) fail('cut order must be source or nearest');
  number(overcutMm, 'overcut', 0, 2);
  if (marginMm === undefined) return;
  const limit = weedMarginLimit(registration);
  if (limit < 0.5) fail('weed box needs a registration gap at least 6.5 mm wider than the mark length plus half its thickness');
  number(marginMm, 'weed box margin', 0.5, clean(limit));
}

function cutSettings(options, registration, art, paths, capture, placement) {
  if (['cutOrder', 'overcutMm', 'weedMarginMm', 'weedLines'].every(key => options[key] === undefined)) return undefined;
  const order = options.cutOrder ?? 'source', overcutMm = options.overcutMm ?? 0, marginMm = options.weedMarginMm;
  if (options.weedLines !== undefined && typeof options.weedLines !== 'boolean') fail('weed lines must be true or false');
  if (options.weedLines && marginMm === undefined) fail('weed lines require a weed box margin');
  checkCutSettings(order, overcutMm, marginMm, registration);
  let printable;
  if (options.weedLines && capture.printableBoundsMm !== undefined) {
    if (!Array.isArray(capture.printableBoundsMm) || capture.printableBoundsMm.length > 3000) fail('invalid printable bounds');
    printable = capture.printableBoundsMm.map(rect => {
      bounds(rect, 'source printable bounds');
      return { ...rect, x: clean(rect.x + placement.dxMm), y: clean(rect.y + placement.dyMm) };
    });
  }
  return { order, overcutMm, weed: marginMm === undefined ? null : weedGeometry(marginMm, options.weedLines === true, art, paths, printable) };
}

function validateCut(cut, job) {
  record(cut, ['order', 'overcutMm', 'weed'], 'cut');
  if (cut.weed !== null) record(cut.weed, ['marginMm', 'gutterLines', 'box', 'lines', 'printableBounds'], 'weed');
  if (cut.weed !== null && typeof cut.weed.gutterLines !== 'boolean') fail('weed.gutterLines must be true or false');
  checkCutSettings(cut.order, cut.overcutMm, cut.weed?.marginMm, job.registration);
  if (cut.weed === null) return;
  const expected = weedGeometry(cut.weed.marginMm, cut.weed.gutterLines, job.artworkBounds, job.paths, cut.weed.printableBounds);
  assertExpected(cut.weed.box, expected.box, 'weed box');
  if (!Array.isArray(cut.weed.lines) || cut.weed.lines.length !== expected.lines.length) fail('weed lines do not match the cut paths');
  cut.weed.lines.forEach((line, i) => {
    record(line, ['points'], 'weed line');
    if (!Array.isArray(line.points) || line.points.length !== 2) fail('each weed line needs two points');
    line.points.forEach((point, j) => assertExpected(point, expected.lines[i].points[j], `weed line ${i + 1} point ${j + 1}`));
  });
}

export function createJob(capture, options = {}) {
  if (!capture || typeof capture !== 'object') fail('capture must be an object');
  record(options, ['sheetWidthMm', 'sheetHeightMm', 'lengthMm', 'thicknessMm', 'gapMm', 'name', 'cutOrder', 'overcutMm', 'weedMarginMm', 'weedLines'], 'options');
  bounds(capture.boundsMm, 'capture bounds');
  paths(capture.paths, capture.boundsMm);
  source(capture.source);
  const sheet = { widthMm: options.sheetWidthMm ?? 457.2, heightMm: options.sheetHeightMm ?? 609.6 };
  number(sheet.widthMm, 'sheet width', 1, 50_000); number(sheet.heightMm, 'sheet height', 1, 50_000);
  const registration = { type: 'type2', lengthMm: options.lengthMm ?? 10, thicknessMm: options.thicknessMm ?? 0.5, gapMm: options.gapMm ?? 20 };
  settings(registration);
  registration.frame = layout(sheet, capture.boundsMm, registration);
  registration.points = pointsFor(registration.frame);
  registration.blankingRects = blankingFor(registration.points, registration);
  const artworkBounds = {
    x: clean(registration.frame.left + registration.gapMm), y: clean(registration.frame.bottom + registration.gapMm),
    width: capture.boundsMm.width, height: capture.boundsMm.height,
  };
  const placement = { dxMm: clean(artworkBounds.x - capture.boundsMm.x), dyMm: clean(artworkBounds.y - capture.boundsMm.y) };
  const placed = capture.paths.map(path => ({ sourceId: path.sourceId, closed: true, points: path.points.map(p => ({ x: clean(p.x + placement.dxMm), y: clean(p.y + placement.dyMm) })) }));
  const cut = cutSettings(options, registration, artworkBounds, placed, capture, placement);
  const job = {
    format: 'graphtec-print-cut', version: cut ? 2 : 1, name: options.name ?? 'Graphtec print-and-cut', model: 'CE8000',
    sheet, registration, placement, artworkBounds, paths: placed,
    ...(cut ? { cut } : {}),
    source: structuredClone(capture.source),
  };
  return validateJob(job);
}

export function validateJob(job) {
  checkJSON(job);
  const fields = ['format', 'version', 'name', 'model', 'sheet', 'registration', 'placement', 'artworkBounds', 'paths', 'source'];
  record(job, job.version === 2 ? [...fields, 'cut'] : fields, 'job');
  if (job.format !== 'graphtec-print-cut' || ![1, 2].includes(job.version) || job.model !== 'CE8000') fail('unsupported format, version or cutter model');
  if (job.version === 2 && !Object.hasOwn(job, 'cut')) fail('version 2 jobs require cut settings');
  text(job.name, 'job name');
  record(job.sheet, ['widthMm', 'heightMm'], 'sheet');
  number(job.sheet.widthMm, 'sheet width', 1, 50_000); number(job.sheet.heightMm, 'sheet height', 1, 50_000);
  const r = job.registration;
  record(r, ['type', 'lengthMm', 'thicknessMm', 'gapMm', 'frame', 'points', 'blankingRects'], 'registration');
  if (r.type !== 'type2') fail('only Type 2 registration marks are supported');
  settings(r);
  bounds(job.artworkBounds, 'artwork bounds');
  const expectedFrame = layout(job.sheet, job.artworkBounds, r);
  assertExpected(r.frame, expectedFrame, 'registration frame');
  assertExpected(job.artworkBounds, {
    x: clean(expectedFrame.left + r.gapMm), y: clean(expectedFrame.bottom + r.gapMm),
    width: job.artworkBounds.width, height: job.artworkBounds.height,
  }, 'artwork bounds');
  const expectedPoints = pointsFor(expectedFrame);
  if (!Array.isArray(r.points) || r.points.length !== 4) fail('registration requires exactly four points');
  r.points.forEach((point, i) => assertExpected(point, expectedPoints[i], `registration point ${i + 1}`));
  const expectedBlanks = blankingFor(expectedPoints, r);
  if (!Array.isArray(r.blankingRects) || r.blankingRects.length !== 4) fail('registration requires exactly four blanking rectangles');
  r.blankingRects.forEach((rectangle, i) => assertExpected(rectangle, expectedBlanks[i], `blanking rectangle ${i + 1}`));
  record(job.placement, ['dxMm', 'dyMm'], 'placement');
  number(job.placement.dxMm, 'placement dx'); number(job.placement.dyMm, 'placement dy');
  paths(job.paths, job.artworkBounds, r.frame);
  if (job.version === 2) validateCut(job.cut, job);
  source(job.source);
  return job;
}

function boxCorners(box) {
  return [{ x: box.left, y: box.bottom }, { x: box.right, y: box.bottom }, { x: box.right, y: box.top }, { x: box.left, y: box.top }];
}

// Weeding cuts always follow the designs so the sheet stays whole while designs are cut.
function *cutStrokes(job, cut, position, toSteps) {
  const groups = [
    job.paths.map(path => ({ points: path.points, closed: true, weed: false })),
    (cut.weed?.lines ?? []).map(line => ({ points: line.points, closed: false, weed: true })),
    cut.weed ? [{ points: boxCorners(cut.weed.box), closed: true, weed: true }] : [],
  ];
  // Greedy nearest neighbour from P1, also choosing where each closed path starts
  // and which end of each weed line to start from.
  for (const group of groups) {
    if (cut.order === 'source') {
      yield* group;
      continue;
    }
    const remaining = [...group];
    while (remaining.length) {
      let best;
      const at = position();
      remaining.forEach((stroke, index) => {
        const starts = stroke.closed ? stroke.points.map((_, i) => i) : [0, stroke.points.length - 1];
        for (const start of starts) {
          const candidate = toSteps(stroke.points[start]);
          const distance = Math.hypot(candidate.x - at.x, candidate.y - at.y);
          if (!best || distance < best.distance - EPS) best = { distance, index, start };
        }
      });
      const [stroke] = remaining.splice(best.index, 1);
      const points = stroke.closed
        ? [...stroke.points.slice(best.start), ...stroke.points.slice(0, best.start)]
        : best.start ? [...stroke.points].reverse() : stroke.points;
      // The encoder advances to the actual quantized lift point before the next choice.
      yield { ...stroke, points };
    }
  }
}

// Continue past the start of a closed path so the cut fully closes.
function overcutPoints(points, distance) {
  const extra = [];
  let remaining = distance;
  for (let i = 0; i < points.length && remaining > EPS; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (length >= remaining) {
      const t = remaining / length;
      extra.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      remaining = 0;
    } else {
      extra.push(b);
      remaining -= length;
    }
  }
  return extra;
}

export function encodeGPGL(job, { stepMm = 0.025 } = {}) {
  validateJob(job);
  if (!STEPS.includes(stepMm)) fail('panel step must be 0.1, 0.05, 0.025 or 0.01 mm');
  const cut = job.cut ?? { order: 'source', overcutMm: 0, weed: null };
  const origin = job.registration.points[0];
  const commands = [];
  let feedMin = Infinity, feedMax = -Infinity, crossfeedMin = Infinity, crossfeedMax = -Infinity;
  let maxAxisRoundingMm = 0, penUpTravelMm = 0, at = { x: 0, y: 0 };
  const toSteps = p => ({
    x: Math.round((p.y - origin.y) / stepMm),
    y: Math.round((origin.x - p.x) / stepMm),
  });
  const quantize = p => {
    const feed = p.y - origin.y, crossfeed = origin.x - p.x;
    const { x, y } = toSteps(p);
    feedMin = Math.min(feedMin, x);
    feedMax = Math.max(feedMax, x);
    crossfeedMin = Math.min(crossfeedMin, y);
    crossfeedMax = Math.max(crossfeedMax, y);
    maxAxisRoundingMm = Math.max(maxAxisRoundingMm, Math.abs(x * stepMm - feed), Math.abs(y * stepMm - crossfeed));
    return { x, y };
  };
  const pair = p => `${p.x},${p.y}\x03`;
  const sameStep = (a, b) => a.x === b.x && a.y === b.y;
  for (const stroke of cutStrokes(job, cut, () => at, toSteps)) {
    const vertices = stroke.points.map(quantize);
    penUpTravelMm += Math.hypot(vertices[0].x - at.x, vertices[0].y - at.y) * stepMm;
    if (!stroke.closed) {
      if (sameStep(vertices[0], vertices[1])) fail('weed line becomes degenerate at the selected panel step');
      commands.push(`M${pair(vertices[0])}`, `D${pair(vertices[1])}`, `M${pair(vertices[1])}`);
      at = vertices[1];
      continue;
    }
    while (vertices.length > 1 && sameStep(vertices.at(-1), vertices[0])) vertices.pop();
    if (!nondegenerate(vertices)) fail('cut path becomes degenerate at the selected panel step');
    commands.push(`M${pair(vertices[0])}`);
    for (const point of vertices.slice(1)) commands.push(`D${pair(point)}`);
    commands.push(`D${pair(vertices[0])}`);
    let last = vertices[0];
    for (const point of cut.overcutMm ? overcutPoints(stroke.points, cut.overcutMm).map(quantize) : []) {
      if (sameStep(point, last)) continue;
      commands.push(`D${pair(point)}`);
      last = point;
    }
    commands.push(`M${pair(last)}`);
    at = last;
  }
  const data = Buffer.from(commands.join(''), 'ascii');
  return {
    data, bytes: data.length, pointCount: job.paths.reduce((count, path) => count + path.points.length, 0),
    pathCount: job.paths.length, weedPathCount: cut.weed ? cut.weed.lines.length + 1 : 0,
    cutOrder: cut.order, overcutMm: cut.overcutMm, penUpTravelMm: clean(penUpTravelMm), stepMm,
    nominalFeedMm: clean(job.registration.frame.top - job.registration.frame.bottom),
    nominalCrossfeedMm: clean(job.registration.frame.right - job.registration.frame.left),
    plottedBoundsMm: {
      feedMin: clean(feedMin * stepMm), feedMax: clean(feedMax * stepMm),
      crossfeedMin: clean(crossfeedMin * stepMm), crossfeedMax: clean(crossfeedMax * stepMm),
    },
    maxAxisRoundingMm: clean(maxAxisRoundingMm),
  };
}

const calibrationSource = 'example:ce8000-pen-calibration';
const calibrationPaths = [
  { sourceId: 'calibration:square', closed: true, points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }] },
  { sourceId: 'calibration:orientation', closed: true, points: [{ x: 2, y: 2 }, { x: 5, y: 2 }, { x: 2, y: 4 }] },
];

export function createCalibrationJob({ sheetWidthMm = 215.9, sheetHeightMm = 279.4 } = {}) {
  return createJob({
    boundsMm: { x: 0, y: 0, width: 10, height: 10 },
    paths: calibrationPaths,
    source: { documentId: calibrationSource, pageIndex: 1 },
  }, { sheetWidthMm, sheetHeightMm, name: 'CE8000 10 mm pen calibration' });
}

const svgPathData = vertices => vertices.map((p, i) => `${i ? 'L' : 'M'} ${p.x} ${p.y}`).join(' ');

function svgRegistrationMarks(job) {
  const thickness = job.registration.thicknessMm;
  return job.registration.points.map(point => {
    const geometry = svgPathData(markVertices(point, job.registration.lengthMm));
    return `<path d="${geometry}" fill="none" stroke="black" stroke-width="${thickness}" stroke-linecap="butt" stroke-linejoin="miter"/>`;
  }).join('');
}

export function renderCalibrationSheetSVG(job) {
  validateJob(job);
  const { widthMm: width, heightMm: height } = job.sheet;
  const expected = createCalibrationJob({ sheetWidthMm: width, sheetHeightMm: height });
  if (job.source.documentId !== calibrationSource || job.paths.length !== expected.paths.length ||
      job.registration.lengthMm !== expected.registration.lengthMm ||
      job.registration.thicknessMm !== expected.registration.thicknessMm ||
      !job.registration.points.every((point, index) => same(point.x, expected.registration.points[index].x) && same(point.y, expected.registration.points[index].y)) ||
      !job.paths.every((path, index) => {
        const wanted = expected.paths[index];
        return path.sourceId === wanted.sourceId && path.points.length === wanted.points.length &&
          path.points.every((point, pointIndex) => same(point.x, wanted.points[pointIndex].x) && same(point.y, wanted.points[pointIndex].y));
      })) fail('the job is not a standard CE8000 pen calibration job');
  const references = job.paths.map(path => `<path d="${svgPathData(path.points)} Z"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}mm" height="${height}mm" viewBox="0 0 ${width} ${height}"><title>CE8000 10 mm pen calibration reference</title><g transform="translate(0 ${height}) scale(1 -1)">${svgRegistrationMarks(job)}<g fill="none" stroke="#777" stroke-width="0.25">${references}</g></g></svg>`;
}

export function renderJobSVG(job) {
  validateJob(job);
  const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
  const height = job.sheet.heightMm;
  const blanks = job.registration.blankingRects.map(r => `<rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" fill="white"/>`).join('');
  const cuts = job.paths.map(p => `<path d="${svgPathData(p.points)} Z" fill="none" stroke="red" stroke-width="0.25"/>`).join('');
  const weed = job.cut?.weed;
  const weeding = weed ? `<g fill="none" stroke="#1a73e8" stroke-width="0.25" stroke-dasharray="2 1"><path d="${svgPathData(boxCorners(weed.box))} Z"/>${weed.lines.map(line => `<path d="${svgPathData(line.points)}"/>`).join('')}</g>` : '';
  const marks = svgRegistrationMarks(job);
  const labels = job.registration.points.map(p => `<text x="${p.x}" y="${clean(height - p.y + (p.label === 'P1' || p.label === 'P3' ? 7 : -4))}" text-anchor="middle" font-size="4">${p.label}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${job.sheet.widthMm}mm" height="${height}mm" viewBox="0 0 ${job.sheet.widthMm} ${height}" role="img" aria-label="${escape(job.name)}"><title>${escape(job.name)}</title><rect width="100%" height="100%" fill="white" stroke="#999" stroke-width="0.3"/><g transform="translate(0 ${height}) scale(1 -1)">${cuts}${weeding}${blanks}${marks}</g><g fill="#333" font-family="sans-serif">${labels}<path d="M 7 22 L 7 40 M 4 36 L 7 40 L 10 36" fill="none" stroke="#333" stroke-width="0.5"/><text x="12" y="33" font-size="4">Feed</text></g></svg>`;
}
