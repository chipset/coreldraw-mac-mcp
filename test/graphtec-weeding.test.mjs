import test from 'node:test';
import assert from 'node:assert/strict';
import { createJob, validateJob, encodeGPGL, renderJobSVG } from '../graphtec/job.mjs';

const square = (id, x, y, size = 20) => ({ sourceId: id, closed: true,
  points: [{ x, y }, { x: x + size, y }, { x: x + size, y: y + size }, { x, y: y + size }] });
// Two-by-two grid of 20 mm designs with 10 mm gutters.
const grid = { boundsMm: { x: 0, y: 0, width: 50, height: 50 },
  paths: [square('a', 0, 0), square('b', 30, 0), square('c', 0, 30), square('d', 30, 30)],
  printableBoundsMm: [{ x: 0, y: 0, width: 20, height: 20 }, { x: 30, y: 0, width: 20, height: 20 },
    { x: 0, y: 30, width: 20, height: 20 }, { x: 30, y: 30, width: 20, height: 20 }],
  source: { documentId: 'name:Grid', pageIndex: 1 } };

function moves(data) {
  return data.toString('ascii').split('\x03').filter(Boolean).map(command => {
    const [x, y] = command.slice(1).split(',').map(Number);
    return { pen: command[0], x, y };
  });
}

test('jobs without cut settings stay version 1', () => {
  const job = createJob(grid);
  assert.equal(job.version, 1);
  assert.equal(Object.hasOwn(job, 'cut'), false);
});

test('a weed box surrounds the artwork and gutter lines run between designs only', () => {
  const job = createJob(grid, { weedMarginMm: 3, weedLines: true });
  assert.equal(job.version, 2);
  const { box, lines } = job.cut.weed;
  const art = job.artworkBounds;
  assert.deepEqual(box, { left: art.x - 3, bottom: art.y - 3, right: art.x + 53, top: art.y + 53 });
  assert.equal(lines.length, 2);
  const vertical = lines.find(line => line.points[0].x === line.points[1].x);
  const horizontal = lines.find(line => line.points[0].y === line.points[1].y);
  assert.equal(vertical.points[0].x, art.x + 25);
  assert.deepEqual([vertical.points[0].y, vertical.points[1].y], [box.bottom, box.top]);
  assert.equal(horizontal.points[0].y, art.y + 25);
});

test('staggered designs only get lines where a gap runs the full width', () => {
  const staggered = { ...grid, paths: [square('a', 0, 0), square('b', 15, 30)] };
  const { lines } = createJob(staggered, { weedMarginMm: 2, weedLines: true }).cut.weed;
  assert.equal(lines.length, 1);
  assert.equal(lines[0].points[0].y, lines[0].points[1].y);
});

test('printable artwork and its clearance suppress intersecting weed lines', () => {
  const options = { weedMarginMm: 2, weedLines: true };
  for (const banner of [
    { x: 0, y: 8, width: 50, height: 4 },
    { x: 22, y: 0, width: 2.9, height: 20 },
  ]) {
    const job = createJob({ ...grid, printableBoundsMm: [...grid.printableBoundsMm, banner] }, options);
    const { lines } = job.cut.weed;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].points[0].y, lines[0].points[1].y);
    assert.deepEqual(validateJob(JSON.parse(JSON.stringify(job))), job);
    job.cut.weed.lines = createJob(grid, options).cut.weed.lines;
    assert.throws(() => encodeGPGL(job), /weed lines/);
  }
});

test('unproven print clearance cannot authorize gutter cuts in new or saved jobs', () => {
  const options = { weedMarginMm: 2, weedLines: true };
  const job = createJob(grid, options);
  delete job.cut.weed.printableBounds;
  assert.throws(() => encodeGPGL(job), /printable bounds/i);
  const unmeasured = { ...grid };
  delete unmeasured.printableBoundsMm;
  assert.throws(() => createJob(unmeasured, options), /printable bounds/i);
  assert.doesNotThrow(() => createJob(unmeasured, { weedMarginMm: 2 }));
  assert.doesNotThrow(() => createJob({ ...unmeasured, paths: [grid.paths[0]] }, options));
});

test('weed settings are bounded by the registration gap and must be consistent', () => {
  assert.throws(() => createJob(grid, { weedMarginMm: 4 }), /weed box margin/);
  assert.doesNotThrow(() => createJob(grid, { weedMarginMm: 8, gapMm: 30 }));
  assert.throws(() => createJob(grid, { weedLines: true }), /require a weed box margin/);
  assert.throws(() => createJob(grid, { cutOrder: 'random' }), /cut order/);
  assert.throws(() => createJob(grid, { overcutMm: 3 }), /overcut/);
  assert.throws(() => createJob(grid, { weedMarginMm: 2, gapMm: 16 }), /registration gap/);
});

test('validation re-derives weed geometry and rejects tampering', () => {
  const job = createJob(grid, { weedMarginMm: 3, weedLines: true });
  const moved = structuredClone(job); moved.cut.weed.box.left -= 1;
  assert.throws(() => validateJob(moved), /weed box/);
  const extra = structuredClone(job); extra.cut.weed.lines.push(extra.cut.weed.lines[0]);
  assert.throws(() => validateJob(extra), /weed lines/);
  const throughDesign = structuredClone(job); throughDesign.cut.weed.lines[0].points[0].x += 5; throughDesign.cut.weed.lines[0].points[1].x += 5;
  assert.throws(() => validateJob(throughDesign), /weed line/);
  const missing = structuredClone(job); delete missing.cut;
  assert.throws(() => validateJob(missing), /require cut settings/);
  const v1 = structuredClone(job); v1.version = 1;
  assert.throws(() => validateJob(v1), /unsupported field/);
});

test('weeding is cut after every design, and only closed paths get overcut', () => {
  const job = createJob(grid, { weedMarginMm: 3, weedLines: true, overcutMm: 1 });
  const program = encodeGPGL(job, { stepMm: 0.1 });
  assert.equal(program.weedPathCount, 3);
  const commands = moves(program.data);
  const penDowns = commands.filter(c => c.pen === 'D');
  // Four designs: 4 edges + 1 overcut each. Two lines: 1 each. Box: 4 edges + 1 overcut.
  assert.equal(penDowns.length, 4 * 5 + 2 + 5);
  // Designs (closed, overcut), then the two open gutter lines, then the closed weed box.
  assert.equal(commands.map(c => c.pen).join(''), 'MDDDDDM'.repeat(4) + 'MDM'.repeat(2) + 'MDDDDDM');
});

test('overcut continues 1 mm along the first edge past the start', () => {
  const job = createJob({ ...grid, paths: [square('a', 0, 0)] , boundsMm: { x: 0, y: 0, width: 20, height: 20 } }, { overcutMm: 1 });
  const commands = moves(encodeGPGL(job, { stepMm: 0.1 }).data);
  // M start, D ×3, D start, D overcut, M overcut.
  assert.deepEqual(commands.map(c => c.pen).join(''), 'MDDDDDM');
  const [start, , , , closing, overcut, lift] = commands;
  assert.deepEqual([closing.x, closing.y], [start.x, start.y]);
  assert.equal(Math.hypot(overcut.x - start.x, overcut.y - start.y), 10);
  assert.deepEqual([lift.x, lift.y], [overcut.x, overcut.y]);
});

test('nearest ordering cuts the same paths with less pen-up travel', () => {
  const scattered = { boundsMm: { x: 0, y: 0, width: 100, height: 100 },
    paths: [square('far', 80, 80), square('near', 80, 0), square('mid', 0, 0), square('top', 0, 80)],
    source: { documentId: 'name:Scatter', pageIndex: 1 } };
  const source = encodeGPGL(createJob(scattered, { cutOrder: 'source' }), { stepMm: 0.1 });
  const nearest = encodeGPGL(createJob(scattered, { cutOrder: 'nearest' }), { stepMm: 0.1 });
  assert.equal(nearest.cutOrder, 'nearest');
  assert.ok(nearest.penUpTravelMm < source.penUpTravelMm, `${nearest.penUpTravelMm} vs ${source.penUpTravelMm}`);
  const count = data => moves(data).filter(c => c.pen === 'D').length;
  assert.equal(count(nearest.data), count(source.data));
  // P1 is lower right, so the first cut starts at the lower-right design's nearest corner.
  const first = moves(nearest.data)[0];
  const sourceFirst = moves(source.data)[0];
  assert.notDeepEqual([first.x, first.y], [sourceFirst.x, sourceFirst.y]);
});

test('actual quantized overcut endpoints drive both travel distance and nearest ordering', () => {
  const fixture = { ...grid, boundsMm: { x: 0, y: 0, width: 40, height: 10 },
    paths: [square('first', 38, 0, 2), square('left', 36, 0, 1), square('above', 39, 4, 1)] };
  for (const order of ['source', 'nearest']) {
    const program = encodeGPGL(createJob(fixture, { cutOrder: order, overcutMm: 1.98 }), { stepMm: 0.1 });
    const commands = moves(program.data);
    let position = { x: 0, y: 0 }, travel = 0;
    for (const point of commands) {
      if (point.pen === 'M') travel += Math.hypot(point.x - position.x, point.y - position.y) * program.stepMm;
      position = point;
    }
    assert.ok(Math.abs(program.penUpTravelMm - travel) < 1e-7);
    if (order === 'nearest') {
      const secondStart = commands.filter(point => point.pen === 'M')[2];
      assert.deepEqual(secondStart, { pen: 'M', x: 240, y: 200 });
    }
  }
});

test('the job preview SVG shows weeding as a dashed outline', () => {
  const svg = renderJobSVG(createJob(grid, { weedMarginMm: 3, weedLines: true }));
  assert.match(svg, /stroke-dasharray="2 1"/);
  assert.equal((svg.match(/<path d="M/g) || []).length >= 4 + 3, true);
});
